//! Follow-up jobs of a content change: virus scan (`queueScan`) and preview
//! (`queueThumbnail`). Failures are logged, never raised: the finished mutation stands.

use serde_json::json;

use crate::ctx::Ctx;
use crate::jobs::JobQueue;
use crate::model::JobType;
use crate::preview_kind::supports_thumbnail;

/// Attempt budget of a scan job.
const SCAN_MAX_ATTEMPTS: i32 = 8;
/// Attempt budget of a thumbnail job.
const THUMBNAIL_MAX_ATTEMPTS: i32 = 2;

/// Queue a virus scan of one binary while scanning is configured (`queueScan`).
pub async fn queue_scan(ctx: &Ctx, object_key: &str) {
    if !ctx.config.clamav_enabled() {
        return;
    }
    let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
    if let Err(err) = queue
        .enqueue_raw(
            JobType::VirusScan,
            json!({ "objectKey": object_key }),
            SCAN_MAX_ATTEMPTS,
        )
        .await
    {
        tracing::error!(error = ?err.source_error(), object_key, "failed to queue scan");
    }
}

/// Queue a preview when the type and size support one (`queueThumbnail`).
pub async fn queue_thumbnail(ctx: &Ctx, file_id: &str, mime_type: &str, size: i64, display_name: &str) {
    let size = u64::try_from(size).unwrap_or(0);
    if !supports_thumbnail(
        mime_type,
        size,
        display_name,
        ctx.config.office_previews_enabled(),
    ) {
        return;
    }
    let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
    if let Err(err) = queue
        .enqueue_raw(
            JobType::Thumbnail,
            json!({ "fileId": file_id }),
            THUMBNAIL_MAX_ATTEMPTS,
        )
        .await
    {
        tracing::error!(error = ?err.source_error(), file_id, "failed to queue thumbnail");
    }
}
