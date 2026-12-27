//! Compression trigger and derivative promotion (R5.5; port of `actions/compress.ts`). The
//! gzip work itself is the worker's `COMPRESSION` handler (R10).

use serde::Serialize;
use serde_json::json;

use crate::access::write::{assert_not_read_only, assert_write_access};
use crate::audit::{AuditAction, AuditTarget};
use crate::compression::is_already_compressed;
use crate::content::queue_thumbnail;
use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppResult};
use crate::files::index::{bump_search_epoch, update_search_vector};
use crate::files::meta::bust_file_meta;
use crate::files::{Actor, FileIdResult, audit_as};
use crate::jobs::{DEFAULT_MAX_ATTEMPTS, JobQueue};
use crate::model::{File, JobType, ScanStatus};
use crate::quota::assert_within_quota;

/// MIME type of a compressed copy.
pub const GZIP_MIME: &str = "application/gzip";

/// `{ jobId }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobIdResult {
    /// The queued job.
    pub job_id: String,
}

/// Queue a gzip derivative of a file the caller manages (`compress`). Already-compressed
/// formats are refused up front.
pub async fn compress(ctx: &Ctx, actor: &Actor<'_>, file_id: &str) -> AppResult<JobIdResult> {
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    if is_already_compressed(&file.mime_type) {
        return Err(AppError::bad_request("This file type is already compressed"));
    }
    /* The copy counts against the owner's quota; the worker checks its real size. */
    let default_quota = ctx.config.default_storage_quota_mb;
    assert_within_quota(&ctx.db, &ctx.redis, default_quota, file.owner_id.as_deref(), 1).await?;
    let payload = json!({ "fileId": file_id, "userId": actor.id });
    let job = JobQueue::new(ctx.db.clone(), ctx.redis.clone())
        .enqueue_raw(JobType::Compression, payload, DEFAULT_MAX_ATTEMPTS)
        .await?;
    let metadata = json!({ "jobId": job.id });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileCompress,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(JobIdResult { job_id: job.id })
}

/// Point `target` at `source`'s content (inside the swap transaction); `409` unless it still
/// holds `current_key`, so a concurrent replace or promotion is never overwritten.
async fn take_content(
    tx: &mut sqlx::PgConnection,
    target_id: &str,
    current_key: &str,
    source: &File,
    object_key: &str,
    display_name: Option<&str>,
) -> AppResult<()> {
    let updated = sqlx::query!(
        r#"UPDATE file SET "objectKey" = $2, "mimeType" = $3, size = $4, "scanStatus" = $5,
            "scanSignature" = $6, "scannedAt" = $7, "scanEngine" = $8, "thumbnailKey" = NULL,
            "thumbnailFailedAt" = NULL, "displayName" = COALESCE($9, "displayName"), sha256 = $10
        WHERE id = $1 AND "objectKey" = $11"#,
        target_id,
        object_key,
        source.mime_type,
        source.size,
        source.scan_status as Option<ScanStatus>,
        source.scan_signature,
        source.scanned_at,
        source.scan_engine,
        display_name,
        source.sha256,
        current_key
    )
    .execute(tx)
    .await?;
    require_swapped(updated.rows_affected())
}

fn require_swapped(rows: u64) -> AppResult<()> {
    if rows == 1 {
        Ok(())
    } else {
        Err(AppError::conflict(
            "The file was modified concurrently. Please retry.",
        ))
    }
}

/// Name of a file once it holds content of `mime_type`: a gzip copy ends in `.gz`, and taking the
/// uncompressed content back drops that ending again.
fn promoted_name(name: &str, mime_type: &str) -> String {
    let plain = name.strip_suffix(".gz").unwrap_or(name);
    if mime_type == GZIP_MIME {
        format!("{plain}.gz")
    } else {
        plain.to_owned()
    }
}

/// Make a derivative the primary content of its source file (`promoteDerivative`): the two
/// rows swap content, and the derivative keeps the original as `<name> (Original)`. The caller
/// must manage both: each row ends up with the other one's content.
pub async fn promote_derivative(
    ctx: &Ctx,
    actor: &Actor<'_>,
    derivative_id: &str,
) -> AppResult<FileIdResult> {
    let not_found = || AppError::not_found("Derivative file not found");
    let derivative = File::find(&ctx.db, derivative_id).await?.ok_or_else(not_found)?;
    let original_id = derivative.derived_from_id.clone().ok_or_else(not_found)?;
    let original = assert_write_access(&ctx.db, &ctx.redis, actor.access(), &original_id, false).await?;
    assert_not_read_only(original.is_read_only, actor.role)?;
    let derivative = assert_write_access(&ctx.db, &ctx.redis, actor.access(), derivative_id, false).await?;
    let renamed = format!("{} (Original)", original.display_name);
    let promoted = promoted_name(&original.display_name, &derivative.mime_type);

    /* objectKey is unique: the derivative parks its key before the original takes it. */
    let parked_key = format!("swap/{derivative_id}");
    let mut tx = ctx.db.begin().await?;
    let parked = sqlx::query!(
        r#"UPDATE file SET "objectKey" = $2 WHERE id = $1 AND "objectKey" = $3"#,
        derivative_id,
        parked_key,
        derivative.object_key
    )
    .execute(&mut *tx)
    .await?;
    require_swapped(parked.rows_affected())?;
    take_content(
        &mut tx,
        &original_id,
        &original.object_key,
        &derivative,
        &derivative.object_key,
        Some(&promoted),
    )
    .await?;
    take_content(
        &mut tx,
        derivative_id,
        &parked_key,
        &original,
        &original.object_key,
        Some(&renamed),
    )
    .await?;
    tx.commit().await?;

    /* Both thumbnails showed the content their row no longer holds. */
    let stale: Vec<String> = [&original.thumbnail_key, &derivative.thumbnail_key]
        .into_iter()
        .flatten()
        .cloned()
        .collect();
    if !stale.is_empty()
        && let Err(err) = ctx.storage.remove_many(&stale).await
    {
        tracing::warn!(error = ?err.source_error(), "failed to remove stale thumbnails");
    }
    let thumbnails = [
        (
            original_id.as_str(),
            derivative.mime_type.as_str(),
            derivative.size,
            promoted.as_str(),
        ),
        (
            derivative_id,
            original.mime_type.as_str(),
            original.size,
            renamed.as_str(),
        ),
    ];
    for (id, mime_type, size, name) in thumbnails {
        let size = u64::try_from(size).unwrap_or_default();
        if let Err(err) = queue_thumbnail(ctx, id, mime_type, size, name).await {
            tracing::error!(file_id = id, error = ?err.source_error(), "failed to queue thumbnail");
        }
    }
    bust_file_meta(&ctx.redis, &original_id).await;
    bust_file_meta(&ctx.redis, derivative_id).await;
    drive::queue_sync_files(ctx, &[&original_id, derivative_id]).await;
    update_search_vector(&ctx.db, &original_id).await?;
    update_search_vector(&ctx.db, derivative_id).await?;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({ "derivativeId": derivative_id });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FilePromoteDerivative,
        AuditTarget::File,
        &original_id,
        Some(metadata),
    )
    .await;
    Ok(FileIdResult { file_id: original_id })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn promoted_names_follow_the_content() {
        assert_eq!(promoted_name("notes.txt", GZIP_MIME), "notes.txt.gz");
        assert_eq!(promoted_name("notes.txt.gz", GZIP_MIME), "notes.txt.gz");
        assert_eq!(promoted_name("notes.txt.gz", "text/plain"), "notes.txt");
        assert_eq!(promoted_name("notes.txt", "text/plain"), "notes.txt");
    }
}
