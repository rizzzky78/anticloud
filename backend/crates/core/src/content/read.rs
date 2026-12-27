//! Read side: who may receive which bytes (`resolveReadAccess` and the gates of the download
//! routes).

use chrono::Utc;
use secrecy::SecretString;
use sqlx::PgPool;

use crate::access::folders::is_isolated_path;
use crate::access::{AccessUser, access_for};
use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::file_password::is_file_locked;
use crate::model::{File, FileVersion, Job, JobStatus, JobType, Role, Timestamp, User, Visibility};

/// Without a thumbnail, list previews fall back to the original only below this size.
pub const PREVIEW_ORIGINAL_MAX_BYTES: i64 = 3 * 1024 * 1024;

fn now() -> Timestamp {
    Utc::now().naive_utc()
}

/// Not soft-deleted and not past its TTL.
fn is_live(file: &File) -> bool {
    file.deleted_at.is_none() && file.expires_at.is_none_or(|at| at > now())
}

/// A live file the caller may read, with the resolved level (`resolveReadAccess`). `None` when
/// the file is missing, deleted, expired, not readable, or password-locked for this caller
/// (`unlock_cookie` is the caller's `ac_file_<id>` cookie).
pub async fn readable_file(
    ctx: &Ctx,
    user: Option<AccessUser<'_>>,
    file_id: &str,
    unlock_cookie: Option<&str>,
) -> AppResult<Option<(File, Role)>> {
    let Some(file) = File::find(&ctx.db, file_id).await?.filter(is_live) else {
        return Ok(None);
    };
    let Some(level) = access_for(&ctx.db, &ctx.redis, user, file_id).await? else {
        return Ok(None);
    };
    if locked(&file, level, unlock_cookie, &ctx.config.better_auth_secret) {
        return Ok(None);
    }
    Ok(Some((file, level)))
}

/// Whether the caller must still enter the file's password.
pub(super) fn locked(file: &File, level: Role, unlock_cookie: Option<&str>, secret: &SecretString) -> bool {
    is_file_locked(
        &file.id,
        file.access_password_hash.as_deref(),
        level,
        unlock_cookie,
        secret,
    )
}

/// A historical version of a non-deleted file the signed-in caller may read, with the file's
/// display name. `None` for a missing version, a version of another file, or no access.
pub async fn readable_version(
    ctx: &Ctx,
    user: AccessUser<'_>,
    file_id: &str,
    version_id: &str,
    unlock_cookie: Option<&str>,
) -> AppResult<Option<(FileVersion, String)>> {
    let Some(version) = FileVersion::find(&ctx.db, version_id)
        .await?
        .filter(|v| v.file_id == file_id)
    else {
        return Ok(None);
    };
    let Some(file) = File::find(&ctx.db, file_id)
        .await?
        .filter(|f| f.deleted_at.is_none())
    else {
        return Ok(None);
    };
    let Some(level) = access_for(&ctx.db, &ctx.redis, Some(user), file_id).await? else {
        return Ok(None);
    };
    if locked(&file, level, unlock_cookie, &ctx.config.better_auth_secret) {
        return Ok(None);
    }
    Ok(Some((version, file.display_name)))
}

/// Shape of permanent URL tokens: 36-char legacy uuids or 32-char base64url.
fn is_token_shaped(token: &str) -> bool {
    (16..=64).contains(&token.len())
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// The file behind a permanent URL token, if it may be served anonymously right now:
/// live, `PUBLIC`, not mention-restricted, outside isolated folders and not password-locked
/// for this browser. `unlock_cookie` looks up the caller's `ac_file_<id>` cookie for a file id
/// (only known once the token resolves).
pub async fn permanent_file(
    ctx: &Ctx,
    token: &str,
    unlock_cookie: impl FnOnce(&str) -> Option<String>,
) -> AppResult<Option<File>> {
    if !is_token_shaped(token) {
        return Ok(None);
    }
    let id = sqlx::query_scalar!(r#"SELECT id FROM file WHERE "permanentUrlToken" = $1"#, token)
        .fetch_optional(&ctx.db)
        .await?;
    let Some(id) = id else { return Ok(None) };
    let Some(file) = File::find(&ctx.db, &id).await?.filter(is_live) else {
        return Ok(None);
    };
    if file.visibility != Visibility::Public || file.is_mention_restricted {
        return Ok(None);
    }
    if is_isolated_path(&ctx.db, &file.folder_path).await?
        || locked(
            &file,
            Role::Guest,
            unlock_cookie(&file.id).as_deref(),
            &ctx.config.better_auth_secret,
        )
    {
        return Ok(None);
    }
    Ok(Some(file))
}

/// A finished bulk archive the caller may download.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArchiveDownload {
    /// Storage key of the ZIP.
    pub key: String,
    /// When the job was created (names the download).
    pub created_at: Timestamp,
}

/// The ZIP of a completed `BULK_ARCHIVE` job, for its requester or a SUPERADMIN. The object's
/// existence is the caller's check (`Storage::stat`), as archives are garbage-collected.
pub async fn job_archive(
    db: &PgPool,
    user_id: &str,
    role: Role,
    job_id: &str,
) -> AppResult<Option<ArchiveDownload>> {
    let Some(job) = Job::find(db, job_id).await? else {
        return Ok(None);
    };
    if job.kind != JobType::BulkArchive || job.status != JobStatus::Completed {
        return Ok(None);
    }
    let requester = job.payload.get("userId").and_then(|v| v.as_str());
    if requester != Some(user_id) && role != Role::Superadmin {
        return Ok(None);
    }
    let key = job
        .result
        .as_ref()
        .and_then(|r| r.get("archiveKey"))
        .and_then(|v| v.as_str())
        .filter(|k| !k.is_empty());
    Ok(key.map(|key| ArchiveDownload {
        key: key.to_owned(),
        created_at: job.created_at,
    }))
}

/// Storage key of a user's avatar, if any.
pub async fn avatar_key(db: &PgPool, user_id: &str) -> AppResult<Option<String>> {
    Ok(User::find(db, user_id).await?.and_then(|u| u.avatar_key))
}

#[cfg(test)]
mod tests {
    use super::is_token_shaped;

    #[test]
    fn token_shape_matches_the_typescript_regex() {
        assert!(is_token_shaped("0b9f6a3e-6f1c-4b43-9a59-1f9a2c0d7e11"));
        assert!(is_token_shaped("AbCdEfGhIjKlMnOpQrStUvWxYz012345"));
        assert!(!is_token_shaped("short"));
        assert!(!is_token_shaped("has/slash-and-enough-chars"));
        assert!(!is_token_shaped(&"a".repeat(65)));
    }
}
