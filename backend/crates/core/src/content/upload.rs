//! Write side: new uploads and content replacement (`app/api/files/upload`,
//! `app/api/files/[id]/replace`, `replaceFileContent` / `pruneVersions` / `afterContentChange`
//! of `lib/versions.ts`, `queueScan`, `queueThumbnail`).

use chrono::{DateTime, Utc};
use secrecy::SecretString;
use serde::Serialize;
use serde_json::json;
use tokio::io::AsyncRead;

use crate::access::{AccessUser, access_for, assert_can_upload, assert_not_read_only};
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::cache::del;
use crate::content::read::locked;
use crate::ctx::Ctx;
use crate::drive;
use crate::duplicates::{DuplicateFile, find_duplicates};
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::file_password::{hash_file_password, validate_file_password};
use crate::files::index::bump_search_epoch;
use crate::folders::{governing_folder, lock_folder_for_insert};
use crate::ids::{new_cuid, new_uuid};
use crate::jobs::JobQueue;
use crate::model::{File, JobType, Role, ScanStatus, Timestamp, Visibility};
use crate::notify::{NotificationKind, notify_file_owner};
use crate::paths::{display_name_param, folder_path_param, mime_type_param};
use crate::preview_kind::supports_thumbnail;
use crate::quota::{assert_within_quota, assert_within_quota_locked, bust_storage_usage};
use crate::rate_limit::{REPLACE_RATE_LIMIT, UPLOAD_RATE_LIMIT, check_rate_limit, replace_key, upload_key};
use crate::redis::{Namespace, key};
use crate::scan::{ScanPolicy, initial_scan_status};
use crate::search::index_file;
use crate::sniff::resolve_upload_mime;
use crate::storage::{KeyPrefix, build_object_key};

/// Hard cap per upload request (2 GiB).
pub const MAX_UPLOAD_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// Attempts of a scan job: about 30 minutes of backoff, enough for a clamd that is still
/// downloading its signatures.
const SCAN_MAX_ATTEMPTS: i32 = 8;
/// Attempts of a thumbnail job.
const THUMBNAIL_MAX_ATTEMPTS: i32 = 2;

fn now() -> Timestamp {
    Utc::now().naive_utc()
}

/// The `Content-Length` of an upload: required, at most [`MAX_UPLOAD_BYTES`]. Zero is valid
/// (folder uploads carry empty `.gitkeep` files).
pub fn parse_content_length(raw: Option<&str>) -> AppResult<u64> {
    let size = raw
        .and_then(|v| v.trim().parse::<u64>().ok())
        .ok_or_else(|| AppError::bad_request("Content-Length header is required"))?;
    if size > MAX_UPLOAD_BYTES {
        return Err(AppError::bad_request("File exceeds the 2 GB upload limit"));
    }
    Ok(size)
}

/// Validated metadata of a new upload (`metaSchema` of the upload route). Header values arrive
/// already percent-decoded.
#[derive(Debug)]
pub struct UploadMeta {
    /// User-visible name.
    pub display_name: String,
    /// Client-declared MIME type (verified against the content later).
    pub declared_mime: String,
    /// Target folder.
    pub folder_path: String,
    /// Visibility of the new file.
    pub visibility: Visibility,
    /// Optional access password.
    pub password: Option<SecretString>,
    /// Optional expiry, as sent (kept for the audit entry) and parsed.
    pub expires_at: Option<(String, Timestamp)>,
}

impl UploadMeta {
    /// Validate every field and report all problems at once, joined with `"; "` like the TS
    /// route joins Zod issues. Absent optional headers take the TS defaults.
    pub fn parse(
        display_name: Option<&str>,
        content_type: Option<&str>,
        folder_path: Option<&str>,
        visibility: Option<&str>,
        password: Option<&str>,
        expires_at: Option<&str>,
    ) -> AppResult<Self> {
        let mut issues = Vec::new();
        let mut take = |result: AppResult<String>| match result {
            Ok(value) => Some(value),
            Err(err) => {
                issues.push(err.message().to_owned());
                None
            }
        };
        let display_name = take(display_name_param(display_name.unwrap_or_default()));
        let declared_mime = take(mime_type_param(
            content_type.unwrap_or("application/octet-stream"),
        ));
        let folder_path = take(folder_path_param(folder_path.unwrap_or("/")));
        let visibility = match visibility.unwrap_or("PRIVATE") {
            "PUBLIC" => Some(Visibility::Public),
            "PRIVATE" => Some(Visibility::Private),
            _ => take(Err(AppError::bad_request(
                r#"Invalid option: expected one of "PUBLIC"|"PRIVATE""#,
            )))
            .map(|_| Visibility::Private),
        };
        let password = password.filter(|p| !p.is_empty());
        if let Some(password) = password {
            take(validate_file_password(password).map(|()| String::new()));
        }
        let expires_at = expires_at
            .filter(|v| !v.is_empty())
            .and_then(|raw| match parse_expiry(raw) {
                Ok(at) => Some((raw.to_owned(), at)),
                Err(err) => take(Err(err)).map(|_| (String::new(), now())),
            });
        match (display_name, declared_mime, folder_path, visibility) {
            (Some(display_name), Some(declared_mime), Some(folder_path), Some(visibility))
                if issues.is_empty() =>
            {
                Ok(Self {
                    display_name,
                    declared_mime,
                    folder_path,
                    visibility,
                    password: password.map(|p| SecretString::from(p.to_owned())),
                    expires_at,
                })
            }
            _ => Err(AppError::bad_request(issues.join("; "))),
        }
    }
}

/// `z.iso.datetime()` (UTC `Z` form only) that lies in the future.
fn parse_expiry(raw: &str) -> AppResult<Timestamp> {
    let at = raw
        .ends_with('Z')
        .then(|| DateTime::parse_from_rfc3339(raw).ok())
        .flatten()
        .ok_or_else(|| AppError::bad_request("Invalid ISO datetime"))?
        .with_timezone(&Utc);
    if at <= Utc::now() {
        return Err(AppError::bad_request("Expiration must be a future date"));
    }
    Ok(at.naive_utc())
}

/// A new file row to store content for ([`ingest_upload`]).
#[derive(Debug)]
pub struct NewUpload<'a> {
    /// Owner of the new file (`None` for unowned).
    pub owner_id: Option<&'a str>,
    /// Who uploaded the bytes (scan gate exemption).
    pub uploader_id: Option<&'a str>,
    /// Validated display name.
    pub display_name: &'a str,
    /// Validated folder path.
    pub folder_path: &'a str,
    /// Visibility.
    pub visibility: Visibility,
    /// Client-declared MIME type, verified against the content.
    pub declared_mime: &'a str,
    /// `scrypt:` hash of an access password.
    pub access_password_hash: Option<String>,
    /// Expiry.
    pub expires_at: Option<Timestamp>,
    /// Exact body length.
    pub size: u64,
}

/// What [`ingest_upload`] stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredUpload {
    /// New file id (uuid v4).
    pub id: String,
    /// Storage key.
    pub object_key: String,
    /// Verified MIME type.
    pub mime_type: String,
    /// Stored bytes.
    pub size: i64,
    /// Hex SHA-256.
    pub sha256: String,
    /// Initial scan status.
    pub scan_status: Option<ScanStatus>,
}

/// Stream `body` into storage and record the file row, shared by the upload route and the
/// share-link drop upload. The object is removed again if the MIME check or the insert fails.
/// Then, best-effort: bust the owner's usage, queue the scan, and (scanning off) the
/// thumbnail.
pub async fn ingest_upload<R: AsyncRead + Unpin + Send>(
    ctx: &Ctx,
    new: &NewUpload<'_>,
    body: R,
) -> AppResult<StoredUpload> {
    let object = build_object_key(None, KeyPrefix::File, None);
    let id = new_uuid();
    let policy = ScanPolicy::from(ctx.config.as_ref());
    let scan_status = initial_scan_status(policy);
    let row_key = object.key.clone();
    let governed_by = governing_folder(&ctx.db, new.folder_path).await?;
    let stored = ctx
        .storage
        .put_compensated(
            &object.key,
            body,
            Some(new.size),
            new.declared_mime,
            |outcome| async move {
                let mime_type = resolve_upload_mime(new.declared_mime, &outcome.head)?.to_owned();
                let size = i64::try_from(outcome.size).map_err(AppError::internal)?;
                let at = now();
                let mut tx = ctx.db.begin().await?;
                let default_quota = ctx.config.default_storage_quota_mb;
                lock_folder_for_insert(&mut tx, new.folder_path, governed_by.as_deref()).await?;
                assert_within_quota_locked(&mut tx, default_quota, new.owner_id, size).await?;
                sqlx::query!(
                    r#"INSERT INTO file (id, "ownerId", "contentUploadedById", "displayName", "objectKey",
                    "mimeType", size, sha256, "scanStatus", "folderPath", visibility,
                    "accessPasswordHash", "expiresAt", "contentUpdatedAt", "createdAt", "updatedAt")
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14, $14)"#,
                    &id,
                    new.owner_id,
                    new.uploader_id,
                    new.display_name,
                    &row_key,
                    mime_type,
                    size,
                    outcome.sha256,
                    scan_status as Option<ScanStatus>,
                    new.folder_path,
                    new.visibility as Visibility,
                    new.access_password_hash,
                    new.expires_at,
                    at,
                )
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                Ok(StoredUpload {
                    id,
                    object_key: row_key,
                    mime_type,
                    size,
                    sha256: outcome.sha256,
                    scan_status,
                })
            },
        )
        .await?;

    bust_storage_usage(&ctx.redis, [new.owner_id]).await;
    if let Err(err) = index_file(&ctx.db, &ctx.redis, &stored.id).await {
        tracing::error!(file_id = %stored.id, error = ?err.source_error(), "failed to index upload");
    }
    if let Err(err) = queue_scan(ctx, &stored.object_key).await {
        tracing::error!(file_id = %stored.id, error = ?err.source_error(), "failed to queue scan");
    }
    // With scanning on, the scan verdict queues the thumbnail instead.
    if !policy.enabled {
        let size = u64::try_from(stored.size).unwrap_or_default();
        if let Err(err) = queue_thumbnail(ctx, &stored.id, &stored.mime_type, size, new.display_name).await {
            tracing::error!(file_id = %stored.id, error = ?err.source_error(), "failed to queue thumbnail");
        }
    }
    Ok(stored)
}

/// Response body of a new upload (`{ id, sha256, scanStatus, duplicates }`).
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadedFile {
    /// New file id.
    pub id: String,
    /// Hex SHA-256 of the content.
    pub sha256: String,
    /// Initial scan status (`PENDING` while scanning is on, else `null`).
    pub scan_status: Option<ScanStatus>,
    /// Identical files the uploader can already see.
    pub duplicates: Vec<DuplicateFile>,
}

/// `POST /api/files/upload`: rate limit, size, metadata, quota, folder permission, then
/// [`ingest_upload`] and the audit entry. `meta` is parsed after the size check, as in TS.
pub async fn upload_file<R: AsyncRead + Unpin + Send>(
    ctx: &Ctx,
    actor: AccessUser<'_>,
    ip: &str,
    content_length: Option<&str>,
    meta: impl FnOnce() -> AppResult<UploadMeta>,
    body: R,
) -> AppResult<UploadedFile> {
    let limit = check_rate_limit(&ctx.redis, &upload_key(actor.id), UPLOAD_RATE_LIMIT).await?;
    if !limit.allowed {
        return Err(AppError::new(AppErrorCode::RateLimited, "Too many uploads"));
    }
    let size = parse_content_length(content_length)?;
    let meta = meta()?;
    let additional = i64::try_from(size).map_err(AppError::internal)?;
    assert_within_quota(
        &ctx.db,
        &ctx.redis,
        ctx.config.default_storage_quota_mb,
        Some(actor.id),
        additional,
    )
    .await?;
    assert_can_upload(&ctx.db, actor, &meta.folder_path).await?;
    let access_password_hash = match meta.password.clone() {
        Some(password) => Some(hash_file_password(password).await?),
        None => None,
    };
    let new = NewUpload {
        owner_id: Some(actor.id),
        uploader_id: Some(actor.id),
        display_name: &meta.display_name,
        folder_path: &meta.folder_path,
        visibility: meta.visibility,
        declared_mime: &meta.declared_mime,
        expires_at: meta.expires_at.as_ref().map(|(_, at)| *at),
        access_password_hash,
        size,
    };
    let stored = ingest_upload(ctx, &new, body).await?;
    let metadata = json!({
        "displayName": meta.display_name,
        "mimeType": stored.mime_type,
        "size": size.to_string(),
        "folderPath": meta.folder_path,
        "visibility": meta.visibility,
        "passwordProtected": new.access_password_hash.is_some(),
        "expiresAt": meta.expires_at.as_ref().map(|(raw, _)| raw),
    });
    let entry = AuditEntry::new(AuditAction::FileUpload)
        .actor(actor.id)
        .ip(ip)
        .target(AuditTarget::File, &stored.id)
        .metadata(metadata);
    record(&ctx.db, entry).await;
    let duplicates = visible_duplicates(ctx, actor, &stored.sha256, &stored.id).await;
    Ok(UploadedFile {
        id: stored.id,
        sha256: stored.sha256,
        scan_status: stored.scan_status,
        duplicates,
    })
}

/// Response of `PUT /api/files/[id]/replace`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReplacedFile {
    /// File id.
    pub id: String,
    /// New version number.
    pub version: i32,
    /// Scan status of the new content (`PENDING` while scanning is on, else `null`).
    pub scan_status: Option<ScanStatus>,
    /// Files with the same content the uploader can already see.
    pub duplicates: Vec<DuplicateFile>,
}

/// A content replacement request (`PUT /api/files/[id]/replace`).
#[derive(Debug, Clone, Copy)]
pub struct ReplaceRequest<'a> {
    /// File to replace.
    pub file_id: &'a str,
    /// Caller.
    pub actor: AccessUser<'a>,
    /// Caller's display name (owner notification).
    pub actor_name: &'a str,
    /// Trusted client address.
    pub ip: &'a str,
    /// Raw `Content-Length`.
    pub content_length: Option<&'a str>,
    /// Raw `Content-Type`; invalid or absent keeps the file's current type.
    pub content_type: Option<&'a str>,
    /// The caller's `ac_file_<id>` cookie.
    pub unlock_cookie: Option<&'a str>,
}

/// Replace a file's content, keeping the previous binary as a version. Missing files and
/// callers below EDITOR both get `404 Not found` (no enumeration); a password the caller has not
/// entered yet is `403`, a read-only file `423`.
pub async fn replace_file<R: AsyncRead + Unpin + Send>(
    ctx: &Ctx,
    req: ReplaceRequest<'_>,
    body: R,
) -> AppResult<ReplacedFile> {
    let not_found = || AppError::not_found("Not found");
    let file = File::find(&ctx.db, req.file_id)
        .await?
        .filter(|f| f.deleted_at.is_none())
        .ok_or_else(not_found)?;
    let level = access_for(&ctx.db, &ctx.redis, Some(req.actor), req.file_id)
        .await?
        .filter(|l| l.at_least(Role::Editor))
        .ok_or_else(not_found)?;
    if locked(&file, level, req.unlock_cookie, &ctx.config.better_auth_secret) {
        return Err(AppError::file_locked());
    }
    assert_not_read_only(file.is_read_only, req.actor.role)?;
    let limit = check_rate_limit(&ctx.redis, &replace_key(req.actor.id), REPLACE_RATE_LIMIT).await?;
    if !limit.allowed {
        return Err(AppError::new(AppErrorCode::RateLimited, "Too many uploads"));
    }
    let size = parse_content_length(req.content_length)?;
    let additional = i64::try_from(size).map_err(AppError::internal)?;
    assert_within_quota(
        &ctx.db,
        &ctx.redis,
        ctx.config.default_storage_quota_mb,
        file.owner_id.as_deref(),
        additional,
    )
    .await?;
    let declared = req
        .content_type
        .and_then(|ct| mime_type_param(ct).ok())
        .unwrap_or_else(|| file.mime_type.clone());

    let object = build_object_key(None, KeyPrefix::File, None);
    let outcome = ctx
        .storage
        .put_stream(&object.key, body, Some(size), &declared)
        .await?;
    let swapped = async {
        let mime_type = resolve_upload_mime(&declared, &outcome.head)?;
        let swap = ContentSwap {
            file_id: req.file_id,
            new_object_key: &object.key,
            mime_type,
            size: additional,
            sha256: Some(&outcome.sha256),
            actor_id: req.actor.id,
        };
        Ok::<_, AppError>((replace_file_content(ctx, &swap).await?, mime_type.to_owned()))
    }
    .await;
    let (version, mime_type) = match swapped {
        Ok(done) => done,
        Err(err) => {
            if let Err(cleanup) = ctx.storage.remove(&object.key).await {
                tracing::warn!(error = ?cleanup.source_error(), "failed to remove orphaned replacement");
            }
            return Err(err);
        }
    };

    bust_storage_usage(&ctx.redis, [file.owner_id.as_deref()]).await;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({
        "mimeType": mime_type,
        "size": size.to_string(),
        "previousVersion": file.version,
        "version": version,
    });
    let entry = AuditEntry::new(AuditAction::FileReplace)
        .actor(req.actor.id)
        .ip(req.ip)
        .target(AuditTarget::File, req.file_id)
        .metadata(metadata);
    record(&ctx.db, entry).await;
    let describe = |name: &str| {
        format!(
            "{} uploaded a new version (v{version}) of \"{name}\".",
            req.actor_name
        )
    };
    let notified = notify_file_owner(
        &ctx.db,
        &ctx.redis,
        req.file_id,
        req.actor.id,
        NotificationKind::FileUpdate,
        describe,
    )
    .await;
    if let Err(err) = notified {
        tracing::warn!(error = ?err.source_error(), "replace notification failed");
    }
    let duplicates = visible_duplicates(ctx, req.actor, &outcome.sha256, req.file_id).await;
    Ok(ReplacedFile {
        id: file.id,
        version,
        scan_status: initial_scan_status(ScanPolicy::from(ctx.config.as_ref())),
        duplicates,
    })
}

/// Files with the same content the caller can already see, at most three. A failed lookup is
/// logged: the content is stored either way.
async fn visible_duplicates(
    ctx: &Ctx,
    actor: AccessUser<'_>,
    sha256: &str,
    file_id: &str,
) -> Vec<DuplicateFile> {
    find_duplicates(&ctx.db, actor, sha256, file_id, 3)
        .await
        .unwrap_or_else(|err| {
            tracing::error!(file_id, error = ?err.source_error(), "failed to find duplicates");
            Vec::new()
        })
}

/// New content for an existing file ([`replace_file_content`]).
#[derive(Debug, Clone, Copy)]
pub struct ContentSwap<'a> {
    /// File whose content changes.
    pub file_id: &'a str,
    /// Storage key of the new, already stored content.
    pub new_object_key: &'a str,
    /// Verified MIME type.
    pub mime_type: &'a str,
    /// Size in bytes.
    pub size: i64,
    /// Hex SHA-256.
    pub sha256: Option<&'a str>,
    /// Who uploaded the new content.
    pub actor_id: &'a str,
}

/// Point a file at freshly stored content and move the previous binary into history
/// (`replaceFileContent`). An optimistic `version` check makes a concurrent replace fail with
/// `409` instead of losing a snapshot. With `FILE_VERSION_LIMIT=0` the old binary is deleted.
/// Afterwards: [`after_content_change`], the `filemeta:` cache entry is dropped and history is
/// pruned to the limit. Returns the new version number.
pub async fn replace_file_content(ctx: &Ctx, swap: &ContentSwap<'_>) -> AppResult<i32> {
    let file = File::find(&ctx.db, swap.file_id)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    let previous_uploader = existing_user_id(
        ctx,
        file.content_uploaded_by_id
            .as_deref()
            .or(file.owner_id.as_deref()),
    )
    .await?;
    let keep_history = ctx.config.file_version_limit > 0;
    let scan_status = initial_scan_status(ScanPolicy::from(ctx.config.as_ref()));
    let next_version = file.version + 1;
    let at = now();

    let mut tx = ctx.db.begin().await?;
    let default_quota = ctx.config.default_storage_quota_mb;
    assert_within_quota_locked(&mut tx, default_quota, file.owner_id.as_deref(), swap.size).await?;
    let updated = sqlx::query!(
        r#"UPDATE file SET "objectKey" = $3, "mimeType" = $4, size = $5, sha256 = $6, "scanStatus" = $7,
            "scanSignature" = NULL, "scannedAt" = NULL, "scanEngine" = NULL, version = $8,
            "contentUploadedById" = $9, "contentUpdatedAt" = $10, "thumbnailKey" = NULL,
            "thumbnailFailedAt" = NULL, "updatedAt" = $10
        WHERE id = $1 AND version = $2"#,
        file.id,
        file.version,
        swap.new_object_key,
        swap.mime_type,
        swap.size,
        swap.sha256,
        scan_status as Option<ScanStatus>,
        next_version,
        swap.actor_id,
        at,
    )
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(AppError::conflict(
            "The file was modified concurrently. Please retry.",
        ));
    }
    if keep_history {
        sqlx::query!(
            r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, sha256,
                "scanStatus", "scanSignature", "scannedAt", "scanEngine", "uploadedById", "uploadedAt", "createdAt")
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)"#,
            new_cuid(),
            file.id,
            file.version,
            file.object_key,
            file.mime_type,
            file.size,
            file.sha256,
            file.scan_status as Option<ScanStatus>,
            file.scan_signature,
            file.scanned_at,
            file.scan_engine,
            previous_uploader,
            file.content_updated_at,
            at,
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;

    if !keep_history && let Err(err) = ctx.storage.remove(&file.object_key).await {
        tracing::error!(file_id = %file.id, error = ?err.source_error(), "failed to remove replaced object");
    }
    let size = u64::try_from(swap.size).unwrap_or_default();
    let target = ThumbnailTarget {
        file_id: &file.id,
        mime_type: swap.mime_type,
        size,
        display_name: &file.display_name,
    };
    after_content_change(
        ctx,
        file.thumbnail_key.as_deref(),
        &target,
        swap.new_object_key,
        scan_status,
        true,
    )
    .await;
    let meta_key = key(Namespace::Filemeta, &[&file.id]);
    if let Err(err) = del(&ctx.redis, &[&meta_key]).await {
        tracing::warn!(error = ?err.source_error(), "failed to bust file metadata cache");
    }
    prune_versions(ctx, &file.id).await;
    Ok(next_version)
}

/// A user id only if the account still exists (foreign-key safety for `uploadedById`).
async fn existing_user_id(ctx: &Ctx, user_id: Option<&str>) -> AppResult<Option<String>> {
    let Some(user_id) = user_id else { return Ok(None) };
    Ok(
        sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE id = $1"#, user_id)
            .fetch_optional(&ctx.db)
            .await?,
    )
}

/// Delete history beyond `FILE_VERSION_LIMIT` (oldest first) with its objects
/// (`pruneVersions`). Returns how many versions were removed. Runs after the content swap is
/// committed, so a failure is logged and never undoes it; the next change prunes again.
pub async fn prune_versions(ctx: &Ctx, file_id: &str) -> usize {
    let keep = i64::from(ctx.config.file_version_limit);
    // Only the keys this statement deleted: a version restored meanwhile is live content.
    let pruned = sqlx::query_scalar!(
        r#"DELETE FROM file_version WHERE id IN (
            SELECT id FROM file_version WHERE "fileId" = $1 ORDER BY version DESC OFFSET $2
        ) RETURNING "objectKey""#,
        file_id,
        keep,
    )
    .fetch_all(&ctx.db)
    .await;
    let keys = match pruned {
        Ok(keys) => keys,
        Err(err) => {
            tracing::error!(file_id, error = %err, "failed to prune old versions");
            return 0;
        }
    };
    if let Err(err) = ctx.storage.remove_many(&keys).await {
        tracing::error!(file_id, error = ?err.source_error(), "failed to remove pruned version objects");
    }
    keys.len()
}

/// What a thumbnail job needs to decide whether one can be made.
#[derive(Debug, Clone, Copy)]
pub struct ThumbnailTarget<'a> {
    /// File id.
    pub file_id: &'a str,
    /// MIME type of the new content.
    pub mime_type: &'a str,
    /// Size of the new content.
    pub size: u64,
    /// Display name (extension-based kinds).
    pub display_name: &'a str,
}

/// Follow-ups after a file's content changed (`afterContentChange`), each best-effort: drop the
/// old thumbnail, queue a scan, and queue a new thumbnail once the content is releasable
/// (scanning off, or already `CLEAN` / `SKIPPED`).
pub async fn after_content_change(
    ctx: &Ctx,
    old_thumbnail_key: Option<&str>,
    target: &ThumbnailTarget<'_>,
    object_key: &str,
    scan_status: Option<ScanStatus>,
    scan: bool,
) {
    if let Some(old) = old_thumbnail_key
        && let Err(err) = ctx.storage.remove(old).await
    {
        tracing::warn!(error = ?err.source_error(), "failed to remove old thumbnail");
    }
    if scan && let Err(err) = queue_scan(ctx, object_key).await {
        tracing::error!(file_id = target.file_id, error = ?err.source_error(), "failed to queue scan");
    }
    let enabled = ctx.config.clamav_enabled();
    let release = scan_status != Some(ScanStatus::Infected)
        && (!enabled || matches!(scan_status, Some(ScanStatus::Clean | ScanStatus::Skipped)));
    if !release {
        return;
    }
    let queued = queue_thumbnail(
        ctx,
        target.file_id,
        target.mime_type,
        target.size,
        target.display_name,
    )
    .await;
    if let Err(err) = queued {
        tracing::error!(file_id = target.file_id, error = ?err.source_error(), "failed to queue thumbnail");
    }
    drive::queue_sync_files(ctx, &[target.file_id]).await;
}

/// Queue a background scan of one stored binary (`queueScan`); no-op while scanning is off.
pub async fn queue_scan(ctx: &Ctx, object_key: &str) -> AppResult<()> {
    if !ctx.config.clamav_enabled() {
        return Ok(());
    }
    JobQueue::new(ctx.db.clone(), ctx.redis.clone())
        .enqueue_raw(
            JobType::VirusScan,
            json!({ "objectKey": object_key }),
            SCAN_MAX_ATTEMPTS,
        )
        .await
        .map(|_| ())
}

/// Queue thumbnail generation when the content supports it (`queueThumbnail`).
pub async fn queue_thumbnail(
    ctx: &Ctx,
    file_id: &str,
    mime_type: &str,
    size: u64,
    display_name: &str,
) -> AppResult<()> {
    if !supports_thumbnail(
        mime_type,
        size,
        display_name,
        ctx.config.office_previews_enabled(),
    ) {
        return Ok(());
    }
    JobQueue::new(ctx.db.clone(), ctx.redis.clone())
        .enqueue_raw(
            JobType::Thumbnail,
            json!({ "fileId": file_id }),
            THUMBNAIL_MAX_ATTEMPTS,
        )
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_length_rules() {
        assert_eq!(parse_content_length(Some("0")).unwrap(), 0);
        assert_eq!(parse_content_length(Some(" 42 ")).unwrap(), 42);
        assert_eq!(
            parse_content_length(Some("2147483648")).unwrap(),
            MAX_UPLOAD_BYTES
        );
        let too_big = parse_content_length(Some("2147483649")).unwrap_err();
        assert_eq!(too_big.message(), "File exceeds the 2 GB upload limit");
        for bad in [None, Some(""), Some("-1"), Some("abc")] {
            assert_eq!(
                parse_content_length(bad).unwrap_err().message(),
                "Content-Length header is required"
            );
        }
    }

    #[test]
    fn meta_defaults_and_validation() {
        let meta = UploadMeta::parse(Some("report.pdf"), None, None, None, Some(""), None).unwrap();
        assert_eq!(meta.declared_mime, "application/octet-stream");
        assert_eq!(meta.folder_path, "/");
        assert_eq!(meta.visibility, Visibility::Private);
        assert!(meta.password.is_none() && meta.expires_at.is_none());

        let err = UploadMeta::parse(
            Some("a.txt"),
            Some("text/plain"),
            Some("/docs"),
            Some("SECRET"),
            Some("abc"),
            Some("2000-01-01T00:00:00Z"),
        )
        .unwrap_err();
        assert_eq!(
            err.message(),
            r#"Invalid option: expected one of "PUBLIC"|"PRIVATE"; Password must be 4-128 characters; Expiration must be a future date"#
        );

        let future =
            (Utc::now() + chrono::Duration::days(1)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let meta = UploadMeta::parse(
            Some("a.txt"),
            None,
            Some("/docs"),
            Some("PUBLIC"),
            Some("hunter22"),
            Some(&future),
        )
        .unwrap();
        assert_eq!(meta.visibility, Visibility::Public);
        assert_eq!(meta.expires_at.unwrap().0, future);
        assert!(
            UploadMeta::parse(
                Some("a.txt"),
                None,
                None,
                None,
                None,
                Some("2030-01-01T00:00:00+02:00")
            )
            .is_err()
        );
    }
}
