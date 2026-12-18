//! File version history (R5.5; port of `lib/versions.ts` and `actions/versions.ts`).
//!
//! The `file` row always points at the live binary. Replacing or restoring content moves the
//! outgoing binary into a `file_version` row, so objects are never overwritten in place and
//! every prior state stays recoverable until pruned past `FILE_VERSION_LIMIT`.

use serde::Serialize;
use serde_json::json;
use sqlx::PgPool;

use crate::access::folders::now_utc;
use crate::access::write::{assert_edit_access, assert_not_read_only, assert_write_access};
use crate::audit::{AuditAction, AuditTarget};
use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppResult};
use crate::files::hooks::{queue_scan, queue_thumbnail};
use crate::files::index::bump_search_epoch;
use crate::files::list::block_name;
use crate::files::meta::bust_file_meta;
use crate::files::{Actor, audit_as, iso};
use crate::model::{File, FileVersion, ScanStatus};
use crate::notify::{NotificationKind, notify_file_owner};
use crate::scan::{ScanPolicy, ScannedContent, initial_scan_status, scan_block};

/// The uploader of a version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct VersionUploader {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
}

/// One history entry (`FileVersionEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileVersionEntry {
    /// Version row id.
    pub id: String,
    /// Version number.
    pub version: i32,
    /// MIME type of this binary.
    pub mime_type: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// Uploader, when the account still exists.
    pub uploaded_by: Option<VersionUploader>,
    /// Uploader id (the scan gate lets them fetch unscanned content).
    pub uploaded_by_id: Option<String>,
    /// When this binary was uploaded (ISO).
    pub uploaded_at: String,
    /// When it was superseded (ISO).
    pub superseded_at: String,
    /// Antivirus verdict.
    pub scan_status: Option<ScanStatus>,
    /// Signature name when infected.
    pub scan_signature: Option<String>,
    /// When the verdict was written (ISO).
    pub scanned_at: Option<String>,
    /// Engine and signature database.
    pub scan_engine: Option<String>,
    /// Gate decision for the viewer the history was listed for.
    pub scan_blocked: Option<String>,
}

/// History of a file, newest first, with each binary's scan gate resolved for `viewer_id`
/// (`listFileVersions`).
pub async fn list_versions(
    db: &PgPool,
    policy: ScanPolicy,
    file_id: &str,
    viewer_id: Option<&str>,
) -> AppResult<Vec<FileVersionEntry>> {
    let rows = sqlx::query!(
        r#"SELECT v.id, v.version, v."mimeType" AS mime_type, v.size, v."uploadedById" AS uploaded_by_id,
            u.name AS "uploader_name?", v."uploadedAt" AS uploaded_at, v."createdAt" AS created_at,
            v."scanStatus" AS "scan_status: ScanStatus", v."scanSignature" AS scan_signature,
            v."scannedAt" AS scanned_at, v."scanEngine" AS scan_engine
        FROM file_version v LEFT JOIN "user" u ON u.id = v."uploadedById"
        WHERE v."fileId" = $1 ORDER BY v.version DESC"#,
        file_id
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|v| {
            let content = ScannedContent {
                scan_status: v.scan_status,
                uploader_id: v.uploaded_by_id.as_deref(),
            };
            FileVersionEntry {
                scan_blocked: block_name(scan_block(policy, content, viewer_id)).map(str::to_owned),
                uploaded_by: v
                    .uploaded_by_id
                    .clone()
                    .zip(v.uploader_name)
                    .map(|(id, name)| VersionUploader { id, name }),
                id: v.id,
                version: v.version,
                mime_type: v.mime_type,
                size: v.size.to_string(),
                uploaded_by_id: v.uploaded_by_id,
                uploaded_at: iso(v.uploaded_at),
                superseded_at: iso(v.created_at),
                scan_status: v.scan_status,
                scan_signature: v.scan_signature,
                scanned_at: v.scanned_at.map(iso),
                scan_engine: v.scan_engine,
            }
        })
        .collect())
}

/// A user id, only if the account still exists (the FK would reject a dangling one).
async fn existing_user_id(db: &PgPool, user_id: Option<&str>) -> AppResult<Option<String>> {
    let Some(user_id) = user_id else { return Ok(None) };
    Ok(
        sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE id = $1"#, user_id)
            .fetch_optional(db)
            .await?,
    )
}

/// Snapshot the file's current content into history (inside the caller's transaction).
async fn snapshot(tx: &mut sqlx::PgConnection, file: &File, uploaded_by: Option<&str>) -> AppResult<()> {
    sqlx::query!(
        r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, sha256, "scanStatus",
            "scanSignature", "scannedAt", "scanEngine", "uploadedById", "uploadedAt")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)"#,
        crate::ids::new_cuid(),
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
        uploaded_by,
        file.content_updated_at
    )
    .execute(tx)
    .await?;
    Ok(())
}

/// The new content a file row takes over.
struct NewContent<'a> {
    object_key: &'a str,
    mime_type: &'a str,
    size: i64,
    sha256: Option<&'a str>,
    scan_status: Option<ScanStatus>,
    scan_signature: Option<&'a str>,
    scanned_at: Option<crate::model::Timestamp>,
    scan_engine: Option<&'a str>,
}

/// Point the row at `content` if it is still at `file.version` (optimistic check).
async fn swap_content(
    tx: &mut sqlx::PgConnection,
    file: &File,
    content: &NewContent<'_>,
    actor_id: &str,
) -> AppResult<()> {
    let updated = sqlx::query!(
        r#"UPDATE file SET "objectKey" = $3, "mimeType" = $4, size = $5, sha256 = $6, "scanStatus" = $7,
            "scanSignature" = $8, "scannedAt" = $9, "scanEngine" = $10, version = $2 + 1,
            "contentUploadedById" = $11, "contentUpdatedAt" = $12, "thumbnailKey" = NULL,
            "thumbnailFailedAt" = NULL
        WHERE id = $1 AND version = $2"#,
        file.id,
        file.version,
        content.object_key,
        content.mime_type,
        content.size,
        content.sha256,
        content.scan_status as Option<ScanStatus>,
        content.scan_signature,
        content.scanned_at,
        content.scan_engine,
        actor_id,
        now_utc()
    )
    .execute(tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(AppError::conflict(
            "The file was modified concurrently. Please retry.",
        ));
    }
    Ok(())
}

/// Drop the stale thumbnail, queue a scan when asked, and release cleared content to the
/// preview and Drive jobs (`afterContentChange`). Content awaiting a verdict is released by
/// the scan job instead; infected content never is.
async fn after_content_change(
    ctx: &Ctx,
    old_thumbnail: Option<&str>,
    file: &File,
    content: (&str, &str, i64, Option<ScanStatus>),
    scan: bool,
) {
    let (object_key, mime_type, size, scan_status) = content;
    if let Some(key) = old_thumbnail
        && let Err(err) = ctx.storage.remove(key).await
    {
        tracing::warn!(error = ?err.source_error(), "failed to remove a stale thumbnail");
    }
    if scan {
        queue_scan(ctx, object_key).await;
    }
    let release = scan_status != Some(ScanStatus::Infected)
        && (!ctx.config.clamav_enabled()
            || matches!(scan_status, Some(ScanStatus::Clean | ScanStatus::Skipped)));
    if release {
        queue_thumbnail(ctx, &file.id, mime_type, size, &file.display_name).await;
        drive::queue_sync_files(ctx, &[&file.id]).await;
    }
}

/// A freshly stored binary that replaces a file's content.
#[derive(Debug, Clone)]
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "W3-A's core::content owns the public copy")
)]
pub(crate) struct Replacement<'a> {
    /// The file.
    pub file_id: &'a str,
    /// Key of the new object.
    pub object_key: &'a str,
    /// MIME type of the new content.
    pub mime_type: &'a str,
    /// Size of the new content.
    pub size: i64,
    /// Hex SHA-256 of the new content.
    pub sha256: Option<&'a str>,
    /// Who uploaded it.
    pub actor_id: &'a str,
}

/// Point a file at freshly uploaded content, moving the previous binary into history
/// (`replaceFileContent`). Returns the new version number.
///
/// Crate-private: W3-A's `core::content` owns the public copy used by the replace route, along
/// with `prune_versions` and `after_content_change`; the orchestrator dedupes the two at merge.
#[cfg_attr(
    not(test),
    expect(dead_code, reason = "W3-A's core::content owns the public copy")
)]
pub(crate) async fn replace_file_content(ctx: &Ctx, input: &Replacement<'_>) -> AppResult<i32> {
    let file = File::find(&ctx.db, input.file_id)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    let previous_uploader = existing_user_id(
        &ctx.db,
        file.content_uploaded_by_id
            .as_deref()
            .or(file.owner_id.as_deref()),
    )
    .await?;
    let keep_history = ctx.config.file_version_limit > 0;
    let scan_status = initial_scan_status(ScanPolicy::from(&*ctx.config));
    let content = NewContent {
        object_key: input.object_key,
        mime_type: input.mime_type,
        size: input.size,
        sha256: input.sha256,
        scan_status,
        scan_signature: None,
        scanned_at: None,
        scan_engine: None,
    };

    let mut tx = ctx.db.begin().await?;
    swap_content(&mut tx, &file, &content, input.actor_id).await?;
    if keep_history {
        snapshot(&mut tx, &file, previous_uploader.as_deref()).await?;
    }
    tx.commit().await?;

    if !keep_history && let Err(err) = ctx.storage.remove(&file.object_key).await {
        tracing::error!(error = ?err.source_error(), "failed to remove the replaced object");
    }
    let change = (input.object_key, input.mime_type, input.size, scan_status);
    after_content_change(ctx, file.thumbnail_key.as_deref(), &file, change, true).await;
    bust_file_meta(&ctx.redis, &file.id).await;
    prune_versions(ctx, &file.id).await?;
    Ok(file.version + 1)
}

/// `{ fileId, restoredVersion }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    /// The file.
    pub file_id: String,
    /// The version that is live again.
    pub restored_version: i32,
}

/// `{ fileId, version }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct VersionDeleted {
    /// The file.
    pub file_id: String,
    /// The deleted version number.
    pub version: i32,
}

/// A version row of `file_id` (`404 Version not found` otherwise).
async fn find_version(db: &PgPool, file_id: &str, version_id: &str) -> AppResult<FileVersion> {
    sqlx::query_as!(
        FileVersion,
        r#"SELECT id, "fileId" AS file_id, version, "objectKey" AS object_key, "mimeType" AS mime_type, size,
            sha256, "scanStatus" AS "scan_status: ScanStatus", "scanSignature" AS scan_signature,
            "scannedAt" AS scanned_at, "scanEngine" AS scan_engine, "uploadedById" AS uploaded_by_id,
            "uploadedAt" AS uploaded_at, "createdAt" AS created_at
        FROM file_version WHERE id = $1 AND "fileId" = $2"#,
        version_id,
        file_id
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("Version not found"))
}

/// Make a historical version live again (`restoreVersion`). EDITOR access, not on read-only
/// files. The current content is snapshotted first, so a restore is itself undoable.
pub async fn restore_version(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    version_id: &str,
) -> AppResult<RestoreResult> {
    let target = find_version(&ctx.db, file_id, version_id).await?;
    let file = assert_edit_access(&ctx.db, &ctx.redis, actor.access(), file_id).await?;
    assert_not_read_only(file.is_read_only, actor.role)?;

    let previous_uploader = existing_user_id(
        &ctx.db,
        file.content_uploaded_by_id
            .as_deref()
            .or(file.owner_id.as_deref()),
    )
    .await?;
    /* Never-scanned history is held as PENDING like fresh content while scanning is on. */
    let restored_status = target
        .scan_status
        .or_else(|| initial_scan_status(ScanPolicy::from(&*ctx.config)));
    let content = NewContent {
        object_key: &target.object_key,
        mime_type: &target.mime_type,
        size: target.size,
        sha256: target.sha256.as_deref(),
        scan_status: restored_status,
        scan_signature: target.scan_signature.as_deref(),
        scanned_at: target.scanned_at,
        scan_engine: target.scan_engine.as_deref(),
    };
    let mut tx = ctx.db.begin().await?;
    /* Release the target's object key before the file row takes it over. */
    sqlx::query!("DELETE FROM file_version WHERE id = $1", target.id)
        .execute(&mut *tx)
        .await?;
    swap_content(&mut tx, &file, &content, actor.id).await?;
    snapshot(&mut tx, &file, previous_uploader.as_deref()).await?;
    tx.commit().await?;

    /* A verdict travels with its binary; only never-scanned content needs a scan. */
    let change = (
        target.object_key.as_str(),
        target.mime_type.as_str(),
        target.size,
        restored_status,
    );
    after_content_change(
        ctx,
        file.thumbnail_key.as_deref(),
        &file,
        change,
        target.scan_status.is_none(),
    )
    .await;
    bust_file_meta(&ctx.redis, &file.id).await;
    prune_versions(ctx, &file.id).await?;

    bump_search_epoch(&ctx.redis).await;
    let (name, version) = (actor.name.to_owned(), target.version);
    let notified = notify_file_owner(
        &ctx.db,
        &ctx.redis,
        file_id,
        actor.id,
        NotificationKind::FileUpdate,
        |display| format!("{name} restored version {version} of \"{display}\"."),
    )
    .await;
    if let Err(err) = notified {
        tracing::warn!(error = ?err.source_error(), "failed to notify the file owner");
    }
    let metadata = json!({ "restoredVersion": target.version });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileVersionRestore,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(RestoreResult {
        file_id: file.id,
        restored_version: target.version,
    })
}

/// Permanently delete one historical version, row then binary (`deleteVersion`). Manage
/// access, not on read-only files.
pub async fn delete_version(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    version_id: &str,
) -> AppResult<VersionDeleted> {
    let target = find_version(&ctx.db, file_id, version_id).await?;
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    assert_not_read_only(file.is_read_only, actor.role)?;

    sqlx::query!("DELETE FROM file_version WHERE id = $1", target.id)
        .execute(&ctx.db)
        .await?;
    if let Err(err) = ctx.storage.remove(&target.object_key).await {
        tracing::error!(error = ?err.source_error(), "failed to remove a version object");
    }
    let metadata = json!({ "version": target.version });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileVersionDelete,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(VersionDeleted {
        file_id: target.file_id,
        version: target.version,
    })
}

/// Keep only the newest `FILE_VERSION_LIMIT` versions (`pruneVersions`). Returns how many
/// were removed. Crate-private, see [`replace_file_content`].
async fn prune_versions(ctx: &Ctx, file_id: &str) -> AppResult<usize> {
    let stale = sqlx::query!(
        r#"SELECT id, "objectKey" AS object_key FROM file_version WHERE "fileId" = $1
        ORDER BY version DESC OFFSET $2"#,
        file_id,
        i64::from(ctx.config.file_version_limit)
    )
    .fetch_all(&ctx.db)
    .await?;
    if stale.is_empty() {
        return Ok(0);
    }
    let ids: Vec<String> = stale.iter().map(|v| v.id.clone()).collect();
    sqlx::query!("DELETE FROM file_version WHERE id = ANY($1)", &ids)
        .execute(&ctx.db)
        .await?;
    let keys: Vec<String> = stale.into_iter().map(|v| v.object_key).collect();
    if let Err(err) = ctx.storage.remove_many(&keys).await {
        tracing::error!(error = ?err.source_error(), "failed to prune version objects");
    }
    Ok(ids.len())
}
