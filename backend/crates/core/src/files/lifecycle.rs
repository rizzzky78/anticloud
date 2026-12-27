//! TTL, recycle bin, permanent delete, read-only, mention restriction, file password and
//! permanent links (R5.4; port of `actions/file-config.ts` and `lib/maintenance.ts#hardDeleteFile`).

use secrecy::SecretString;
use serde::Serialize;
use serde_json::json;

use crate::access::folders::now_utc;
use crate::access::write::{assert_not_read_only, assert_write_access};
use crate::access::{AccessUser, access_for, invalidate};
use crate::audit::{AuditAction, AuditEntry, AuditTarget};
use crate::crypto::new_token_nonce;
use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::file_password::{
    FILE_PASSWORD_MAX, FILE_UNLOCK_MAX_AGE, hash_file_password, unlock_cookie_name, unlock_cookie_value,
    validate_file_password, verify_file_password,
};
use crate::files::index::bump_search_epoch;
use crate::files::list::TRASH_RETENTION_DAYS;
use crate::files::meta::bust_file_meta;
use crate::files::{Actor, FileIdResult, audit_as, parse_iso};
use crate::model::{File, Role};
use crate::quota::bust_storage_usage;
use crate::rate_limit::{RateLimit, check_rate_limit, is_throttled, record_failure};

/// Largest batch of a bulk soft delete.
pub const BULK_DELETE_MAX: usize = 200;
/// Unlock attempts per file and client address per window.
const UNLOCK_LIMIT: RateLimit = RateLimit {
    max: 10,
    window_seconds: 300,
};
/// Failed unlocks per file (all clients) before the file is throttled.
const UNLOCK_FAIL_LIMIT: RateLimit = RateLimit {
    max: 30,
    window_seconds: 15 * 60,
};

/// Recovery past the retention window.
fn window_expired() -> AppError {
    AppError::bad_request(
        "Recovery window has expired (30-day grace period). File must be restored from backup.",
    )
}

/// Set (ISO-8601 UTC, `z.iso.datetime()`) or clear the TTL (`setTTL`). Manage access; not
/// blocked by the read-only flag.
pub async fn set_ttl(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    expires_at: Option<&str>,
) -> AppResult<FileIdResult> {
    let parsed = match expires_at {
        Some(raw) if raw.ends_with('Z') => Some(parse_iso(raw).ok_or_else(invalid_datetime)?),
        Some(_) => return Err(invalid_datetime()),
        None => None,
    };
    if parsed.is_some_and(|at| at <= now_utc()) {
        return Err(AppError::bad_request("Expiration must be a future date"));
    }
    assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    sqlx::query!(
        r#"UPDATE file SET "expiresAt" = $2 WHERE id = $1"#,
        file_id,
        parsed
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({ "expiresAt": expires_at });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileSetTtl,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(FileIdResult::new(file_id))
}

/// zod's message for a malformed ISO datetime.
fn invalid_datetime() -> AppError {
    AppError::bad_request("Invalid ISO datetime")
}

/// Trash one file the caller manages; the caller bumps the search epoch.
async fn trash_one(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<()> {
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    assert_not_read_only(file.is_read_only, actor.role)?;
    sqlx::query!(
        r#"UPDATE file SET "deletedAt" = $2 WHERE id = $1"#,
        file_id,
        now_utc()
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    bust_storage_usage(&ctx.redis, [file.owner_id.as_deref()]).await;
    invalidate(&ctx.redis, None, Some(file_id)).await?;
    drive::queue_sync_files(ctx, &[file_id]).await;
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileSoftDelete,
        AuditTarget::File,
        file_id,
        None,
    )
    .await;
    Ok(())
}

/// Move a file to the recycle bin (`softDeleteFile`). Manage access; read-only files only by
/// a superadmin.
pub async fn soft_delete(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<FileIdResult> {
    trash_one(ctx, actor, file_id).await?;
    bump_search_epoch(&ctx.redis).await;
    Ok(FileIdResult::new(file_id))
}

/// One file a bulk delete could not trash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BulkFailure {
    /// The file.
    pub file_id: String,
    /// Why (the error message, or `Failed to delete file` for unexpected errors).
    pub reason: String,
}

/// Outcome of a bulk soft delete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct BulkDeleteResult {
    /// Trashed ids.
    pub deleted: Vec<String>,
    /// Ids that were refused, with the reason.
    pub failed: Vec<BulkFailure>,
}

/// Trash up to 200 files, each checked on its own so one refusal does not abort the batch
/// (`bulkSoftDeleteFiles`).
pub async fn bulk_soft_delete(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_ids: &[String],
) -> AppResult<BulkDeleteResult> {
    if file_ids.is_empty() || file_ids.len() > BULK_DELETE_MAX || file_ids.iter().any(String::is_empty) {
        return Err(AppError::bad_request("Select between 1 and 200 files"));
    }
    let mut result = BulkDeleteResult {
        deleted: Vec::new(),
        failed: Vec::new(),
    };
    let mut seen = std::collections::HashSet::new();
    for file_id in file_ids.iter().filter(|id| seen.insert(id.as_str())) {
        match trash_one(ctx, actor, file_id).await {
            Ok(()) => result.deleted.push(file_id.clone()),
            Err(err) => result.failed.push(BulkFailure {
                file_id: file_id.clone(),
                reason: if err.code() == AppErrorCode::Internal {
                    "Failed to delete file".to_owned()
                } else {
                    err.message().to_owned()
                },
            }),
        }
    }
    if !result.deleted.is_empty() {
        bump_search_epoch(&ctx.redis).await;
    }
    Ok(result)
}

/// Bring a trashed file back, clearing a TTL that already passed; `Ok(false)` when it was
/// not trashed (idempotent).
async fn untrash(ctx: &Ctx, file: &File) -> AppResult<bool> {
    let Some(deleted_at) = file.deleted_at else {
        return Ok(false);
    };
    let now = now_utc();
    if now - deleted_at > chrono::Duration::days(TRASH_RETENTION_DAYS) {
        return Err(window_expired());
    }
    let ttl_elapsed = file.expires_at.is_some_and(|at| at <= now);
    sqlx::query!(
        r#"UPDATE file SET "deletedAt" = NULL,
            "expiresAt" = CASE WHEN $2 THEN NULL ELSE "expiresAt" END
        WHERE id = $1"#,
        file.id,
        ttl_elapsed
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, &file.id).await;
    bust_storage_usage(&ctx.redis, [file.owner_id.as_deref()]).await;
    bump_search_epoch(&ctx.redis).await;
    Ok(true)
}

/// Recover any trashed file within the retention window (`recoverFile`). Superadmins only.
pub async fn recover(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<FileIdResult> {
    if actor.role != Role::Superadmin {
        return Err(AppError::forbidden("You do not have access to this resource"));
    }
    let file = File::find(&ctx.db, file_id)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    if untrash(ctx, &file).await? {
        drive::queue_sync_files(ctx, &[file_id]).await;
        audit_as(
            &ctx.db,
            actor,
            AuditAction::FileRecover,
            AuditTarget::File,
            file_id,
            None,
        )
        .await;
    }
    Ok(FileIdResult::new(file_id))
}

/// Restore a trashed file the caller manages, within the retention window (`restoreFile`,
/// the user-facing recycle bin).
pub async fn restore(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<FileIdResult> {
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, true).await?;
    if untrash(ctx, &file).await? {
        invalidate(&ctx.redis, None, Some(file_id)).await?;
        drive::queue_sync_files(ctx, &[file_id]).await;
        audit_as(
            &ctx.db,
            actor,
            AuditAction::FileRestore,
            AuditTarget::File,
            file_id,
            None,
        )
        .await;
    }
    Ok(FileIdResult::new(file_id))
}

/// Permanently delete files (`hardDeleteFiles`, shared with the maintenance purge): queue the
/// Drive deletes, delete the rows (grants, tags, notes, versions... cascade), then remove the
/// live binaries, version binaries and thumbnails. Rows go first, so a storage failure only
/// leaves unreferenced objects for the orphan sweep (R9), never rows pointing at nothing.
/// Returns how many rows were deleted.
pub async fn hard_delete_files(ctx: &Ctx, file_ids: &[String]) -> AppResult<u64> {
    if file_ids.is_empty() {
        return Ok(0);
    }
    let files = sqlx::query!(
        r#"SELECT f.id, f."ownerId" AS owner_id, f."objectKey" AS object_key, f."thumbnailKey" AS thumbnail_key,
            COALESCE(array_agg(v."objectKey") FILTER (WHERE v.id IS NOT NULL), '{}') AS "version_keys!"
        FROM file f LEFT JOIN file_version v ON v."fileId" = f.id
        WHERE f.id = ANY($1)
        GROUP BY f.id"#,
        file_ids
    )
    .fetch_all(&ctx.db)
    .await?;
    if files.is_empty() {
        return Ok(0);
    }
    for file in &files {
        drive::queue_delete(ctx, &file.id).await;
    }
    let ids: Vec<String> = files.iter().map(|f| f.id.clone()).collect();
    let deleted = sqlx::query!("DELETE FROM file WHERE id = ANY($1)", &ids)
        .execute(&ctx.db)
        .await?
        .rows_affected();

    let mut keys = Vec::new();
    for file in &files {
        keys.push(file.object_key.clone());
        keys.extend(file.version_keys.iter().cloned());
        keys.extend(file.thumbnail_key.iter().cloned());
    }
    if let Err(err) = ctx.storage.remove_many(&keys).await {
        tracing::error!(error = ?err.source_error(), "object removal failed; the orphan sweep will retry");
    }
    for id in &ids {
        bust_file_meta(&ctx.redis, id).await;
        if let Err(err) = invalidate(&ctx.redis, None, Some(id)).await {
            tracing::warn!(error = ?err.source_error(), "failed to invalidate permissions");
        }
    }
    bust_storage_usage(&ctx.redis, files.iter().map(|f| f.owner_id.as_deref())).await;
    Ok(deleted)
}

/// Permanently delete one file (`hardDeleteFile`).
pub async fn hard_delete(ctx: &Ctx, file_id: &str) -> AppResult<()> {
    hard_delete_files(ctx, &[file_id.to_owned()]).await.map(|_| ())
}

/// Permanently delete a file that is already in the recycle bin (`deleteFilePermanently`).
/// Manage access; read-only files only by a superadmin.
pub async fn delete_permanently(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<FileIdResult> {
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, true).await?;
    if file.deleted_at.is_none() {
        return Err(AppError::bad_request("Move the file to the recycle bin first"));
    }
    assert_not_read_only(file.is_read_only, actor.role)?;
    hard_delete(ctx, file_id).await?;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({ "displayName": file.display_name });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileHardDelete,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(FileIdResult::new(file_id))
}

/// A boolean file flag a manager toggles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileFlag {
    /// `isReadOnly` (`setReadOnly`): refuses content changes for everyone but superadmins.
    ReadOnly,
    /// `isMentionRestricted` (`setMentionRestricted`): public access only for mentioned users.
    MentionRestricted,
}

/// Set a flag. Manage access; never blocked by the current read-only state, so a manager can
/// always lift it.
pub async fn set_flag(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    flag: FileFlag,
    value: bool,
) -> AppResult<FileIdResult> {
    assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    match flag {
        FileFlag::ReadOnly => {
            sqlx::query!(
                r#"UPDATE file SET "isReadOnly" = $2 WHERE id = $1"#,
                file_id,
                value
            )
            .execute(&ctx.db)
            .await?;
        }
        FileFlag::MentionRestricted => {
            sqlx::query!(
                r#"UPDATE file SET "isMentionRestricted" = $2 WHERE id = $1"#,
                file_id,
                value
            )
            .execute(&ctx.db)
            .await?;
        }
    }
    bust_file_meta(&ctx.redis, file_id).await;
    bump_search_epoch(&ctx.redis).await;
    let (action, metadata) = match flag {
        FileFlag::ReadOnly => (AuditAction::FileSetReadonly, json!({ "isReadOnly": value })),
        FileFlag::MentionRestricted => {
            /* The restriction changes every permission decision on the file. */
            invalidate(&ctx.redis, None, Some(file_id)).await?;
            (
                AuditAction::FileSetMentionRestricted,
                json!({ "isMentionRestricted": value }),
            )
        }
    };
    audit_as(&ctx.db, actor, action, AuditTarget::File, file_id, Some(metadata)).await;
    Ok(FileIdResult::new(file_id))
}

/// `{ fileId, hasPassword }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PasswordResult {
    /// The file.
    pub file_id: String,
    /// A password is now set.
    pub has_password: bool,
}

/// Set, change or clear (`None`) a file's access password (`setFilePassword`). Changing the
/// hash revokes every unlock cookie; a public Drive copy is made private first.
pub async fn set_password(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    password: Option<&str>,
) -> AppResult<PasswordResult> {
    if let Some(password) = password {
        validate_file_password(password)?;
    }
    assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    let hash = match password {
        Some(password) => Some(hash_file_password(SecretString::from(password)).await?),
        None => None,
    };
    sqlx::query!(
        r#"UPDATE file SET "accessPasswordHash" = $2 WHERE id = $1"#,
        file_id,
        hash
    )
    .execute(&ctx.db)
    .await?;
    if password.is_some() {
        let demoted = sqlx::query!(
            r#"UPDATE drive_link SET sharing = 'PRIVATE', status = 'PENDING'
            WHERE "fileId" = $1 AND sharing = 'PUBLIC'"#,
            file_id
        )
        .execute(&ctx.db)
        .await?
        .rows_affected();
        if demoted > 0 {
            drive::queue_sync_files(ctx, &[file_id]).await;
        }
    }
    bust_file_meta(&ctx.redis, file_id).await;
    bump_search_epoch(&ctx.redis).await;
    let action = if password.is_some() {
        AuditAction::FilePasswordSet
    } else {
        AuditAction::FilePasswordClear
    };
    audit_as(&ctx.db, actor, action, AuditTarget::File, file_id, None).await;
    Ok(PasswordResult {
        file_id: file_id.to_owned(),
        has_password: password.is_some(),
    })
}

/// `{ ok, message? }` of an unlock attempt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct UnlockResult {
    /// The file is unlocked for this browser.
    pub ok: bool,
    /// Why not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// The `ac_file_<id>` cookie to set after a successful unlock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnlockCookie {
    /// Cookie name.
    pub name: String,
    /// Cookie value.
    pub value: String,
    /// Lifetime in seconds.
    pub max_age: u64,
}

fn refused(message: &str) -> (UnlockResult, Option<UnlockCookie>) {
    (
        UnlockResult {
            ok: false,
            message: Some(message.to_owned()),
        },
        None,
    )
}

/// Unlock a password-protected file for this browser (`unlockFile`). Works for guests too;
/// the caller must already be able to read the file. Rate-limited per file and address, and
/// per file across all addresses, against guessing.
pub async fn unlock(
    ctx: &Ctx,
    user: Option<AccessUser<'_>>,
    ip: &str,
    file_id: &str,
    password: &str,
) -> AppResult<(UnlockResult, Option<UnlockCookie>)> {
    /* The TS bound counts UTF-16 units: a code point takes up to two. */
    let units = crate::paths::utf16_len(password);
    if file_id.is_empty() || file_id.chars().count() > 64 || units == 0 || units > FILE_PASSWORD_MAX * 2 {
        return Err(AppError::bad_request("Invalid request"));
    }
    let limit = check_rate_limit(&ctx.redis, &format!("file-unlock:{file_id}:{ip}"), UNLOCK_LIMIT).await?;
    let fail_key = format!("file-unlock-fail:{file_id}");
    if !limit.allowed || is_throttled(&ctx.redis, &fail_key, UNLOCK_FAIL_LIMIT).await? {
        return Ok(refused("Too many attempts. Try again in a few minutes."));
    }

    let now = now_utc();
    let file = File::find(&ctx.db, file_id)
        .await?
        .filter(|f| f.deleted_at.is_none() && f.expires_at.is_none_or(|at| at > now));
    let level = match &file {
        Some(_) => access_for(&ctx.db, &ctx.redis, user, file_id)
            .await
            .ok()
            .flatten(),
        None => None,
    };
    let (Some(file), Some(_), Some(hash)) = (
        &file,
        level,
        file.as_ref().and_then(|f| f.access_password_hash.clone()),
    ) else {
        return Ok(refused("This file is not available."));
    };

    if !verify_file_password(SecretString::from(password), hash.clone()).await? {
        record_failure(&ctx.redis, &fail_key, UNLOCK_FAIL_LIMIT.window_seconds).await?;
        let mut entry = AuditEntry::new(AuditAction::FileUnlockFailed)
            .target(AuditTarget::File, file_id)
            .ip(ip);
        if let Some(user) = user {
            entry = entry.actor(user.id);
        }
        crate::audit::record(&ctx.db, entry).await;
        return Ok(refused("Incorrect password."));
    }
    let cookie = UnlockCookie {
        name: unlock_cookie_name(&file.id),
        value: unlock_cookie_value(&file.id, Some(&hash), &ctx.config.better_auth_secret),
        max_age: FILE_UNLOCK_MAX_AGE,
    };
    Ok((
        UnlockResult {
            ok: true,
            message: None,
        },
        Some(cookie),
    ))
}

/// `{ fileId, token, url }` of a new permanent link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PermanentToken {
    /// The file.
    pub file_id: String,
    /// The capability token.
    pub token: String,
    /// `<origin>/api/files/p/<token>`.
    pub url: String,
}

/// Generate or rotate the permanent URL token (`generatePermanentToken`): 24 random bytes,
/// base64url. The URL serves only while the file is public. `origin` is the configured origin
/// the caller is on (the route resolves it from the allow-list), so the link works from there.
pub async fn generate_permanent_token(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    origin: &str,
) -> AppResult<PermanentToken> {
    assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    let token = new_token_nonce();
    sqlx::query!(
        r#"UPDATE file SET "permanentUrlToken" = $2 WHERE id = $1"#,
        file_id,
        token
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileGenerateToken,
        AuditTarget::File,
        file_id,
        None,
    )
    .await;
    let origin = origin.trim_end_matches('/');
    Ok(PermanentToken {
        file_id: file_id.to_owned(),
        url: format!("{origin}/api/files/p/{token}"),
        token,
    })
}

/// Revoke the permanent URL token; any existing link stops serving at once
/// (`revokePermanentToken`).
pub async fn revoke_permanent_token(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<FileIdResult> {
    assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    sqlx::query!(
        r#"UPDATE file SET "permanentUrlToken" = NULL WHERE id = $1"#,
        file_id
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileRevokeToken,
        AuditTarget::File,
        file_id,
        None,
    )
    .await;
    Ok(FileIdResult::new(file_id))
}
