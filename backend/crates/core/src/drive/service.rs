//! Account and per-file Drive operations behind the API (port of `actions/google-drive.ts`).
//!
//! Consent is linking a Google account in Better-Auth (Settings). Only a file's owner can mirror
//! it to their own Drive; the copy is then managed by the linking user. Every function answers
//! `404` while the integration is not configured.

use futures::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::google::{self, DriveClient, DriveError};
use super::{DriveJob, enqueue, queue_sync_files};
use crate::access::{self, AccessUser};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::files::{FileIdResult, iso};
use crate::ids::new_cuid;
use crate::jobs::JobQueue;
use crate::model::{DriveSharing, DriveSyncStatus, Role, Timestamp};

/// Drive copies deleted at once while disconnecting: polite to the Drive API, bounded time.
const DELETE_BATCH: usize = 5;

/// The caller's Drive account state (`DriveStatus`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DriveStatus {
    /// The integration is configured (always `true`: a disabled server answers `404`).
    pub enabled: bool,
    /// A Google account is linked.
    pub connected: bool,
    /// Linked, but the Drive checkbox was unticked on Google's consent screen.
    pub scope_missing: bool,
    /// Files the caller mirrors.
    pub linked_files: i64,
    /// Mirrored files whose last sync failed.
    pub failed_files: i64,
}

/// `{ queued }`, the result of a bulk retry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct Queued {
    /// Syncs queued.
    pub queued: usize,
}

/// Result of a disconnect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct Disconnected {
    /// Links dropped.
    pub unlinked: u64,
    /// Drive copies deleted.
    pub removed: usize,
    /// Drive copies that could not be deleted (they stay in the user's Drive).
    pub failed: usize,
}

/// The Drive link of a file as the detail page shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileDriveLink {
    /// The viewer holds the Drive copy and may manage it.
    pub mine: bool,
    /// Mirror state.
    pub status: DriveSyncStatus,
    /// Who may open the Drive copy.
    pub sharing: DriveSharing,
    /// Drive link; only for the holder or when shared publicly.
    pub web_view_link: Option<String>,
    /// Last failure; only for the holder.
    pub last_error: Option<String>,
    /// Last successful sync (ISO-8601).
    pub synced_at: Option<String>,
}

/// Drive state of a file (`FileDriveState`).
#[expect(clippy::struct_excessive_bools, reason = "the TS wire shape")]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileDriveState {
    /// The integration is configured (always `true`: a disabled server answers `404`).
    pub enabled: bool,
    /// The viewer may link this file (owns it).
    pub can_link: bool,
    /// The viewer's Google account is linked with the Drive scope.
    pub connected: bool,
    /// The file has an access password (public Drive sharing is refused then).
    pub has_password: bool,
    /// The file's Drive link, if any.
    pub link: Option<FileDriveLink>,
}

/// Sharing mode requested for a Drive copy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SharingChoice {
    /// Only the Google owner.
    Private,
    /// Anyone with the link.
    Public,
}

impl From<SharingChoice> for DriveSharing {
    fn from(choice: SharingChoice) -> Self {
        match choice {
            SharingChoice::Private => Self::Private,
            SharingChoice::Public => Self::Public,
        }
    }
}

/// `404` while the integration is not configured.
fn require_enabled(ctx: &Ctx) -> AppResult<()> {
    if ctx.config.google_drive_enabled() {
        Ok(())
    } else {
        Err(AppError::not_found(
            "Google Drive integration is not configured on this server",
        ))
    }
}

/// `400` unless the caller linked Google with the Drive scope.
async fn require_connected(ctx: &Ctx, user_id: &str) -> AppResult<()> {
    match google::connection(ctx, user_id).await? {
        Some(account) if account.has_drive_scope() => Ok(()),
        _ => Err(AppError::bad_request("Connect Google Drive in Settings first")),
    }
}

/// A public Drive link would bypass the file's access password.
fn assert_sharing_allowed(sharing: SharingChoice, has_password: bool) -> AppResult<()> {
    if sharing == SharingChoice::Public && has_password {
        return Err(AppError::bad_request(
            "Remove the file's access password before sharing it publicly on Google Drive",
        ));
    }
    Ok(())
}

/// The caller's own link on a file (they hold the Drive copy).
struct OwnLink {
    id: String,
    sharing: DriveSharing,
    drive_file_id: Option<String>,
}

async fn require_own_link(ctx: &Ctx, user_id: &str, file_id: &str) -> AppResult<OwnLink> {
    sqlx::query_as!(
        OwnLink,
        r#"SELECT id, sharing AS "sharing: DriveSharing", "driveFileId" AS drive_file_id
        FROM drive_link WHERE "fileId" = $1 AND "userId" = $2"#,
        file_id,
        user_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(|| AppError::not_found("This file is not linked to your Google Drive"))
}

async fn has_password(ctx: &Ctx, file_id: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar!(
        r#"SELECT "accessPasswordHash" IS NOT NULL AS "locked!" FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .unwrap_or(false))
}

fn audit_entry<'a>(
    user_id: &'a str,
    ip: &'a str,
    action: AuditAction,
    target: AuditTarget,
    id: &'a str,
) -> AuditEntry<'a> {
    AuditEntry::new(action).actor(user_id).target(target, id).ip(ip)
}

/// The caller's Drive account state (`getDriveStatus`).
pub async fn status(ctx: &Ctx, user_id: &str) -> AppResult<DriveStatus> {
    require_enabled(ctx)?;
    let account = google::connection(ctx, user_id).await?;
    let counts = sqlx::query!(
        r#"SELECT count(*) AS "linked!", count(*) FILTER (WHERE status = 'ERROR') AS "failed!"
        FROM drive_link WHERE "userId" = $1"#,
        user_id
    )
    .fetch_one(&ctx.db)
    .await?;
    Ok(DriveStatus {
        enabled: true,
        connected: account.is_some(),
        scope_missing: account.as_ref().is_some_and(|a| !a.has_drive_scope()),
        linked_files: counts.linked,
        failed_files: counts.failed,
    })
}

/// Re-queue every failed link of the caller, e.g. after reconnecting (`retryFailedDriveSyncs`).
pub async fn retry_failed(ctx: &Ctx, user_id: &str) -> AppResult<Queued> {
    require_enabled(ctx)?;
    require_connected(ctx, user_id).await?;
    let failed = sqlx::query_scalar!(
        r#"SELECT "fileId" FROM drive_link WHERE "userId" = $1 AND status = 'ERROR'"#,
        user_id
    )
    .fetch_all(&ctx.db)
    .await?;
    let ids: Vec<&str> = failed.iter().map(String::as_str).collect();
    Ok(Queued {
        queued: queue_sync_files(ctx, &ids).await,
    })
}

/// Disconnect Google Drive (`disconnectGoogleDrive`): optionally delete the Drive copies, revoke
/// the grant at Google, unlink the Google account and drop every link.
pub async fn disconnect(ctx: &Ctx, user_id: &str, remove_copies: bool, ip: &str) -> AppResult<Disconnected> {
    require_enabled(ctx)?;
    let (removed, failed) = if remove_copies {
        delete_copies(ctx, user_id).await?
    } else {
        (0, 0)
    };
    google::revoke_grant(ctx, user_id).await;
    // Better-Auth's `unlinkAccount`: Google is always a secondary, linked-only account here (it
    // never signs anyone in), so removing its row cannot strand a user without a login.
    sqlx::query!(
        r#"DELETE FROM account WHERE "userId" = $1 AND "providerId" = 'google'"#,
        user_id
    )
    .execute(&ctx.db)
    .await?;
    let unlinked = sqlx::query!(r#"DELETE FROM drive_link WHERE "userId" = $1"#, user_id)
        .execute(&ctx.db)
        .await?
        .rows_affected();
    let entry = audit_entry(
        user_id,
        ip,
        AuditAction::DriveDisconnect,
        AuditTarget::User,
        user_id,
    )
    .metadata(json!({ "links": unlinked, "copiesRemoved": removed, "copiesFailed": failed }));
    audit::record(&ctx.db, entry).await;
    Ok(Disconnected {
        unlinked,
        removed,
        failed,
    })
}

/// Delete every Drive copy of the caller, a few at a time; returns `(removed, failed)`. Without a
/// usable grant every copy counts as failed: it stays in the user's Drive.
/// Before an account is deleted: remove its Drive copies and revoke the grant, best-effort.
/// Returns how many copies were removed and how many stayed; `(0, 0)` without the integration.
pub async fn remove_account_copies(ctx: &Ctx, user_id: &str) -> AppResult<(usize, usize)> {
    if !ctx.config.google_drive_enabled() || google::connection(ctx, user_id).await?.is_none() {
        return Ok((0, 0));
    }
    let counts = delete_copies(ctx, user_id).await?;
    google::revoke_grant(ctx, user_id).await;
    Ok(counts)
}

async fn delete_copies(ctx: &Ctx, user_id: &str) -> AppResult<(usize, usize)> {
    let ids = sqlx::query_scalar!(
        r#"SELECT "driveFileId" AS "id!" FROM drive_link WHERE "userId" = $1 AND "driveFileId" IS NOT NULL"#,
        user_id
    )
    .fetch_all(&ctx.db)
    .await?;
    if ids.is_empty() {
        return Ok((0, 0));
    }
    let client = match DriveClient::for_user(ctx, user_id).await {
        Ok(client) => client,
        Err(err) => {
            tracing::warn!(error = %err, "drive copies not removed on disconnect");
            return Ok((0, ids.len()));
        }
    };
    let client = &client;
    let results: Vec<Result<(), DriveError>> = futures::stream::iter(ids)
        .map(|id| async move { client.delete_file(&id).await })
        .buffer_unordered(DELETE_BATCH)
        .collect()
        .await;
    let removed = results.iter().filter(|r| r.is_ok()).count();
    Ok((removed, results.len() - removed))
}

/// Facts of a file the per-file state needs.
struct FileFacts {
    owner_id: Option<String>,
    has_password: bool,
}

/// A link row as the per-file state shows it.
struct LinkFacts {
    user_id: String,
    status: DriveSyncStatus,
    sharing: DriveSharing,
    web_view_link: Option<String>,
    last_error: Option<String>,
    synced_at: Option<Timestamp>,
}

/// Drive state of a file for the detail page; needs read access (`getFileDriveState`).
pub async fn file_state(ctx: &Ctx, user: AccessUser<'_>, file_id: &str) -> AppResult<FileDriveState> {
    require_enabled(ctx)?;
    access::require(&ctx.db, &ctx.redis, Some(user), file_id, Role::Guest).await?;
    let file = sqlx::query_as!(
        FileFacts,
        r#"SELECT "ownerId" AS owner_id, "accessPasswordHash" IS NOT NULL AS "has_password!"
        FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(|| AppError::not_found("File not found"))?;
    let link = sqlx::query_as!(
        LinkFacts,
        r#"SELECT "userId" AS user_id, status AS "status: DriveSyncStatus",
            sharing AS "sharing: DriveSharing", "webViewLink" AS web_view_link,
            "lastError" AS last_error, "syncedAt" AS synced_at
        FROM drive_link WHERE "fileId" = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?;
    let account = google::connection(ctx, user.id).await?;
    Ok(FileDriveState {
        enabled: true,
        can_link: file.owner_id.as_deref() == Some(user.id),
        connected: account.is_some_and(|a| a.has_drive_scope()),
        has_password: file.has_password,
        link: link.map(|link| {
            let mine = link.user_id == user.id;
            FileDriveLink {
                mine,
                status: link.status,
                sharing: link.sharing,
                // A private copy only opens for its Google owner; never leak its URL.
                web_view_link: link
                    .web_view_link
                    .filter(|_| mine || link.sharing == DriveSharing::Public),
                last_error: link.last_error.filter(|_| mine),
                synced_at: link.synced_at.map(iso),
            }
        }),
    })
}

/// Mirror one of the caller's files to their Google Drive (`linkFileToDrive`).
pub async fn link(
    ctx: &Ctx,
    user_id: &str,
    file_id: &str,
    sharing: SharingChoice,
    ip: &str,
) -> AppResult<FileIdResult> {
    require_enabled(ctx)?;
    let file = sqlx::query!(
        r#"SELECT f."ownerId" AS owner_id, f."accessPasswordHash" IS NOT NULL AS "has_password!",
            EXISTS (SELECT 1 FROM drive_link l WHERE l."fileId" = f.id) AS "linked!"
        FROM file f WHERE f.id = $1 AND f."deletedAt" IS NULL"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(|| AppError::not_found("File not found"))?;
    if file.owner_id.as_deref() != Some(user_id) {
        return Err(AppError::forbidden(
            "Only the file's owner can link it to Google Drive",
        ));
    }
    if file.linked {
        return Err(AppError::conflict("This file is already linked to Google Drive"));
    }
    assert_sharing_allowed(sharing, file.has_password)?;
    require_connected(ctx, user_id).await?;

    // The unique `fileId` index turns a concurrent second link into `409 CONFLICT`.
    sqlx::query!(
        r#"INSERT INTO drive_link (id, "fileId", "userId", sharing, "updatedAt")
        VALUES ($1, $2, $3, $4, now() AT TIME ZONE 'UTC')"#,
        new_cuid(),
        file_id,
        user_id,
        DriveSharing::from(sharing) as DriveSharing,
    )
    .execute(&ctx.db)
    .await?;
    queue_sync_files(ctx, &[file_id]).await;
    let entry = audit_entry(user_id, ip, AuditAction::DriveLink, AuditTarget::File, file_id)
        .metadata(json!({ "sharing": DriveSharing::from(sharing) }));
    audit::record(&ctx.db, entry).await;
    Ok(FileIdResult::new(file_id))
}

/// Switch the Drive copy between private and public-link sharing (`setDriveSharing`).
pub async fn set_sharing(
    ctx: &Ctx,
    user_id: &str,
    file_id: &str,
    sharing: SharingChoice,
    ip: &str,
) -> AppResult<FileIdResult> {
    require_enabled(ctx)?;
    let link = require_own_link(ctx, user_id, file_id).await?;
    assert_sharing_allowed(sharing, has_password(ctx, file_id).await?)?;
    let sharing = DriveSharing::from(sharing);
    if link.sharing != sharing {
        sqlx::query!(
            r#"UPDATE drive_link SET sharing = $2, status = 'PENDING', "updatedAt" = now() AT TIME ZONE 'UTC'
            WHERE id = $1"#,
            link.id,
            sharing as DriveSharing,
        )
        .execute(&ctx.db)
        .await?;
        queue_sync_files(ctx, &[file_id]).await;
        let entry = audit_entry(user_id, ip, AuditAction::DriveSharing, AuditTarget::File, file_id)
            .metadata(json!({ "sharing": sharing }));
        audit::record(&ctx.db, entry).await;
    }
    Ok(FileIdResult::new(file_id))
}

/// Re-run the sync of a link after an error (`retryDriveSync`).
pub async fn retry(ctx: &Ctx, user_id: &str, file_id: &str) -> AppResult<FileIdResult> {
    require_enabled(ctx)?;
    let link = require_own_link(ctx, user_id, file_id).await?;
    require_connected(ctx, user_id).await?;
    sqlx::query!(
        r#"UPDATE drive_link SET status = 'PENDING', "updatedAt" = now() AT TIME ZONE 'UTC' WHERE id = $1"#,
        link.id
    )
    .execute(&ctx.db)
    .await?;
    queue_sync_files(ctx, &[file_id]).await;
    Ok(FileIdResult::new(file_id))
}

/// Stop mirroring a file; optionally queue the deletion of its Drive copy
/// (`unlinkFileFromDrive`).
pub async fn unlink(
    ctx: &Ctx,
    user_id: &str,
    file_id: &str,
    remove_copy: bool,
    ip: &str,
) -> AppResult<FileIdResult> {
    require_enabled(ctx)?;
    let link = require_own_link(ctx, user_id, file_id).await?;
    sqlx::query!("DELETE FROM drive_link WHERE id = $1", link.id)
        .execute(&ctx.db)
        .await?;
    if remove_copy && let Some(drive_file_id) = link.drive_file_id {
        let job = DriveJob::Delete {
            user_id: user_id.to_owned(),
            drive_file_id,
        };
        enqueue(&JobQueue::new(ctx.db.clone(), ctx.redis.clone()), &job).await?;
    }
    let entry = audit_entry(user_id, ip, AuditAction::DriveUnlink, AuditTarget::File, file_id)
        .metadata(json!({ "removeCopy": remove_copy }));
    audit::record(&ctx.db, entry).await;
    Ok(FileIdResult::new(file_id))
}
