//! Antivirus quarantine and scan status (R8.3, R11.2; ports of `actions/scan.ts`,
//! `actions/scan-status.ts` and the data of `app/(app)/admin/quarantine/page.tsx`).
//!
//! Every quarantine action is SUPERADMIN-only (checked by the route) and audited. Writes are
//! guarded by the `objectKey` they were decided on, so content replaced meanwhile is never
//! released or reset by mistake: the replace queued its own scan.

use chrono::Utc;
use serde::Serialize;
use serde_json::json;
use utoipa::ToSchema;

use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::content::{queue_scan, queue_thumbnail};
use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppResult};
use crate::files::iso;
use crate::files::lifecycle::hard_delete;
use crate::files::meta::bust_file_meta;
use crate::model::ScanStatus;
use crate::notify::{NotificationKind, NotifyInput, notify};
use crate::scan::{ScanPhase, get_scan_phase};
use crate::search::invalidate_user_search_cache;

/// Rows processed per round trip by the bulk rescan.
const BATCH_SIZE: i64 = 500;
/// ponytail: one page of flagged files (as the TS page); add paging if a quarantine outgrows it.
const MAX_ROWS: i64 = 500;

/// Current antivirus status of a file's content (`getScanStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScanStatusView {
    /// Verdict; `null` = never scanned.
    #[schema(value_type = Option<String>, example = "PENDING")]
    pub scan_status: Option<ScanStatus>,
    /// Where a `PENDING` scan stands; `null` for any other status.
    pub phase: Option<ScanPhase>,
}

/// A quarantine action's result: the file and its new status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScanStatusChange {
    /// The file.
    pub file_id: String,
    /// Its status now (`PENDING` after a rescan, `CLEAN` after a release).
    #[schema(value_type = String, example = "PENDING")]
    pub scan_status: ScanStatus,
}

/// Rows queued again by [`rescan_failed`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct RescanFailedResult {
    /// Files moved from `FAILED` to `PENDING`.
    pub files: u64,
    /// File versions moved from `FAILED` to `PENDING`.
    pub versions: u64,
}

/// Name and email of an owner or uploader on the quarantine page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct QuarantineUser {
    /// Display name.
    pub name: String,
    /// Email address (the page is SUPERADMIN-only).
    pub email: String,
}

/// One flagged file (`QuarantinedFile` of the TS page).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuarantinedFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string (a JSON number loses precision past 2^53).
    pub size: String,
    /// `INFECTED` or `FAILED`.
    #[schema(value_type = String, example = "INFECTED")]
    pub scan_status: ScanStatus,
    /// Signature that matched, if any.
    pub scan_signature: Option<String>,
    /// When the verdict was recorded (ISO-8601).
    pub scanned_at: Option<String>,
    /// clamd engine and database version.
    pub scan_engine: Option<String>,
    /// The file is also in the recycle bin.
    pub in_recycle_bin: bool,
    /// The owner, if any.
    pub owner: Option<QuarantineUser>,
    /// Who uploaded the current content (falls back to the owner).
    pub uploader: Option<QuarantineUser>,
}

/// The quarantine page data.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuarantinePage {
    /// Files flagged `INFECTED` or `FAILED`, newest verdict first (at most 500).
    pub files: Vec<QuarantinedFile>,
    /// Scanning is configured, so rescans are possible.
    pub scanner_enabled: bool,
}

/// Rescans need a scanner (`requireScanner`).
fn require_scanner(ctx: &Ctx) -> AppResult<()> {
    if ctx.config.clamav_enabled() {
        Ok(())
    } else {
        Err(AppError::bad_request(
            "Antivirus scanning is not configured (CLAMAV_HOST is unset)",
        ))
    }
}

fn file_not_found() -> AppError {
    AppError::not_found("File not found")
}

/// Bust the search results cache, which shows the scan badge; a failure is only logged.
async fn bust_search(ctx: &Ctx) {
    if let Err(err) = invalidate_user_search_cache(&ctx.redis).await {
        tracing::warn!(error = %err, "failed to bust the search cache");
    }
}

/// Status of a file's content for live polling (`getScanStatus`). The caller's read access is
/// checked by the route; the signature is not returned here.
pub async fn scan_status(ctx: &Ctx, file_id: &str) -> AppResult<ScanStatusView> {
    let file = sqlx::query!(
        r#"SELECT "scanStatus" AS "scan_status: ScanStatus", "objectKey" AS object_key FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(file_not_found)?;
    let phase = match file.scan_status {
        Some(ScanStatus::Pending) => Some(get_scan_phase(&ctx.redis, &file.object_key).await),
        _ => None,
    };
    Ok(ScanStatusView {
        scan_status: file.scan_status,
        phase,
    })
}

/// The quarantine page: files flagged `INFECTED` or `FAILED`, newest verdict first.
pub async fn list(ctx: &Ctx) -> AppResult<QuarantinePage> {
    let rows = sqlx::query!(
        r#"SELECT f.id, f."displayName" AS display_name, f."mimeType" AS mime_type, f.size,
            f."scanStatus" AS "scan_status!: ScanStatus", f."scanSignature" AS scan_signature,
            f."scannedAt" AS scanned_at, f."scanEngine" AS scan_engine, f."deletedAt" AS deleted_at,
            o.name AS "owner_name?", o.email AS "owner_email?",
            u.name AS "uploader_name?", u.email AS "uploader_email?"
        FROM file f
        LEFT JOIN "user" o ON o.id = f."ownerId"
        LEFT JOIN "user" u ON u.id = COALESCE(f."contentUploadedById", f."ownerId")
        WHERE f."scanStatus" IN ('INFECTED', 'FAILED')
        ORDER BY f."scannedAt" DESC NULLS LAST, f."createdAt" DESC
        LIMIT $1"#,
        MAX_ROWS
    )
    .fetch_all(&ctx.db)
    .await?;
    let user = |name: Option<String>, email: Option<String>| {
        Some(QuarantineUser {
            name: name?,
            email: email?,
        })
    };
    let files = rows
        .into_iter()
        .map(|r| QuarantinedFile {
            id: r.id,
            display_name: r.display_name,
            mime_type: r.mime_type,
            size: r.size.to_string(),
            scan_status: r.scan_status,
            scan_signature: r.scan_signature,
            scanned_at: r.scanned_at.map(iso),
            scan_engine: r.scan_engine,
            in_recycle_bin: r.deleted_at.is_some(),
            owner: user(r.owner_name, r.owner_email),
            uploader: user(r.uploader_name, r.uploader_email),
        })
        .collect();
    Ok(QuarantinePage {
        files,
        scanner_enabled: ctx.config.clamav_enabled(),
    })
}

/// Scan a file's current content again (`rescanFile`): back to `PENDING`, scan queued, audited.
pub async fn rescan_file(ctx: &Ctx, actor_id: &str, file_id: &str) -> AppResult<ScanStatusChange> {
    require_scanner(ctx)?;
    let file = sqlx::query!(
        r#"SELECT "objectKey" AS object_key, "displayName" AS display_name,
            "scanStatus" AS "scan_status: ScanStatus"
        FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(file_not_found)?;

    let updated = sqlx::query!(
        r#"UPDATE file SET "scanStatus" = 'PENDING', "updatedAt" = $3 WHERE id = $1 AND "objectKey" = $2"#,
        file_id,
        file.object_key,
        Utc::now().naive_utc()
    )
    .execute(&ctx.db)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::conflict(
            "The file content changed; reload and try again",
        ));
    }

    queue_scan(ctx, &file.object_key).await?;
    bust_file_meta(&ctx.redis, file_id).await;
    invalidate_user_search_cache(&ctx.redis).await?;
    audit::record(
        &ctx.db,
        AuditEntry::new(AuditAction::FileScanRescan)
            .actor(actor_id)
            .target(AuditTarget::File, file_id)
            .metadata(json!({ "displayName": file.display_name, "previousStatus": file.scan_status })),
    )
    .await;
    Ok(ScanStatusChange {
        file_id: file_id.to_owned(),
        scan_status: ScanStatus::Pending,
    })
}

/// Mark a flagged file as a false positive (`releaseFile`): `CLEAN`, keeping `scanSignature` for
/// history. Audited, and the uploader is told (R8.3). The thumbnail and Drive push a `CLEAN`
/// verdict normally releases run here too, best-effort.
pub async fn release_file(ctx: &Ctx, actor_id: &str, file_id: &str) -> AppResult<ScanStatusChange> {
    let file = sqlx::query!(
        r#"SELECT "objectKey" AS object_key, "displayName" AS display_name, "mimeType" AS mime_type, size,
            "scanStatus" AS "scan_status: ScanStatus", "scanSignature" AS scan_signature,
            "scanEngine" AS scan_engine, "thumbnailKey" AS thumbnail_key,
            COALESCE("contentUploadedById", "ownerId") AS uploader_id
        FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(file_not_found)?;
    if file.scan_status != Some(ScanStatus::Infected) {
        return Err(AppError::bad_request(
            "Only files flagged as infected can be released",
        ));
    }

    let updated = sqlx::query!(
        r#"UPDATE file SET "scanStatus" = 'CLEAN', "updatedAt" = $3
        WHERE id = $1 AND "objectKey" = $2 AND "scanStatus" = 'INFECTED'"#,
        file_id,
        file.object_key,
        Utc::now().naive_utc()
    )
    .execute(&ctx.db)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::conflict("The file changed; reload and try again"));
    }

    bust_file_meta(&ctx.redis, file_id).await;
    invalidate_user_search_cache(&ctx.redis).await?;
    audit::record(
        &ctx.db,
        AuditEntry::new(AuditAction::FileScanReleased)
            .actor(actor_id)
            .target(AuditTarget::File, file_id)
            .metadata(json!({
                "displayName": file.display_name,
                "signature": file.scan_signature,
                "scanEngine": file.scan_engine,
                "objectKey": file.object_key,
            })),
    )
    .await;

    // Independent follow-ups: a queue or notify hiccup must not undo a recorded release.
    if let Some(uploader) = file.uploader_id.as_deref().filter(|id| *id != actor_id) {
        let message = format!(
            "\"{}\" was reviewed by an administrator and released from quarantine.",
            file.display_name
        );
        let input = NotifyInput {
            kind: NotificationKind::Security,
            message: &message,
            file_id: Some(file_id),
        };
        if let Err(err) = notify(&ctx.db, &ctx.redis, [uploader], &input).await {
            tracing::error!(error = %err, "release follow-up failed: notify");
        }
    }
    drive::queue_sync_files(ctx, &[file_id]).await;
    if file.thumbnail_key.is_none() {
        let size = u64::try_from(file.size).unwrap_or(0);
        if let Err(err) = queue_thumbnail(ctx, file_id, &file.mime_type, size, &file.display_name).await {
            tracing::error!(error = %err, "release follow-up failed: thumbnail");
        }
    }
    Ok(ScanStatusChange {
        file_id: file_id.to_owned(),
        scan_status: ScanStatus::Clean,
    })
}

/// Rescan every `FAILED` file and file version, typically after a clamd outage
/// (`rescanFailed`). Walks the rows by id, so a key that changed meanwhile can never loop.
pub async fn rescan_failed(ctx: &Ctx, actor_id: &str) -> AppResult<RescanFailedResult> {
    require_scanner(ctx)?;
    let mut result = RescanFailedResult::default();

    let mut cursor = String::new();
    loop {
        let batch = sqlx::query!(
            r#"UPDATE file SET "scanStatus" = 'PENDING', "updatedAt" = $3 WHERE id IN (
                SELECT id FROM file WHERE "scanStatus" = 'FAILED' AND id > $1 ORDER BY id LIMIT $2)
            RETURNING id, "objectKey" AS object_key"#,
            cursor,
            BATCH_SIZE,
            Utc::now().naive_utc()
        )
        .fetch_all(&ctx.db)
        .await?;
        let Some(last) = batch.iter().map(|row| &row.id).max() else {
            break;
        };
        cursor.clone_from(last);
        for row in &batch {
            queue_scan(ctx, &row.object_key).await?;
            bust_file_meta(&ctx.redis, &row.id).await;
        }
        result.files += batch.len() as u64;
    }

    cursor.clear();
    loop {
        let batch = sqlx::query!(
            r#"UPDATE file_version SET "scanStatus" = 'PENDING' WHERE id IN (
                SELECT id FROM file_version WHERE "scanStatus" = 'FAILED' AND id > $1 ORDER BY id LIMIT $2)
            RETURNING id, "objectKey" AS object_key"#,
            cursor,
            BATCH_SIZE
        )
        .fetch_all(&ctx.db)
        .await?;
        let Some(last) = batch.iter().map(|row| &row.id).max() else {
            break;
        };
        cursor.clone_from(last);
        for row in &batch {
            queue_scan(ctx, &row.object_key).await?;
        }
        result.versions += batch.len() as u64;
    }

    if result.files > 0 {
        bust_search(ctx).await;
    }
    audit::record(
        &ctx.db,
        AuditEntry::new(AuditAction::FileScanRescanFailed)
            .actor(actor_id)
            .metadata(json!({ "files": result.files, "versions": result.versions })),
    )
    .await;
    Ok(result)
}

/// Permanently delete a quarantined file through the shared hard-delete flow
/// (`deleteQuarantinedFile`); unlike the recycle-bin action it need not be soft-deleted first.
pub async fn delete_quarantined(ctx: &Ctx, actor_id: &str, file_id: &str) -> AppResult<()> {
    let file = sqlx::query!(
        r#"SELECT "displayName" AS display_name, "scanStatus" AS "scan_status: ScanStatus",
            "scanSignature" AS scan_signature
        FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(file_not_found)?;
    if !matches!(file.scan_status, Some(ScanStatus::Infected | ScanStatus::Failed)) {
        return Err(AppError::bad_request(
            "Only quarantined files can be deleted from here",
        ));
    }

    hard_delete(ctx, file_id).await?;
    invalidate_user_search_cache(&ctx.redis).await?;
    audit::record(
        &ctx.db,
        AuditEntry::new(AuditAction::FileHardDelete)
            .actor(actor_id)
            .target(AuditTarget::File, file_id)
            .metadata(json!({
                "displayName": file.display_name,
                "scanStatus": file.scan_status,
                "signature": file.scan_signature,
                "source": "quarantine",
            })),
    )
    .await;
    Ok(())
}
