//! Google Drive integration (R11.4; port of `lib/google-drive.ts`).
//!
//! R5 needs only the enqueue hooks that file and folder mutations fire
//! (`queueDriveSync*`, `queueDriveDelete`); the sync handler, OAuth and linking land in R11.
//! Every hook is a no-op while Drive is not configured and never fails its caller: a lost
//! sync is repaired by the next change, a lost delete leaves a stray Drive copy.

use serde_json::json;

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::jobs::JobQueue;
use crate::model::JobType;

/// Attempt budget of Drive jobs (`maxAttempts: 6`).
const DRIVE_MAX_ATTEMPTS: i32 = 6;

/// Queue a sync for every linked file among `file_ids` (`queueDriveSyncFiles`).
pub async fn queue_sync_files(ctx: &Ctx, file_ids: &[&str]) {
    if !ctx.config.google_drive_enabled() || file_ids.is_empty() {
        return;
    }
    let ids: Vec<String> = file_ids.iter().map(|id| (*id).to_owned()).collect();
    let linked = sqlx::query_scalar!(
        r#"SELECT "fileId" FROM drive_link WHERE "fileId" = ANY($1)"#,
        &ids
    )
    .fetch_all(&ctx.db)
    .await;
    enqueue_syncs(ctx, linked).await;
}

/// Queue a sync for every linked file at `path` or below (folder rename, move, delete;
/// `queueDriveSyncSubtree`).
pub async fn queue_sync_subtree(ctx: &Ctx, path: &str) {
    if !ctx.config.google_drive_enabled() {
        return;
    }
    let linked = sqlx::query_scalar!(
        r#"SELECT l."fileId" FROM drive_link l JOIN file f ON f.id = l."fileId"
        WHERE f."folderPath" = $1 OR starts_with(f."folderPath", $2)"#,
        path,
        format!("{path}/")
    )
    .fetch_all(&ctx.db)
    .await;
    enqueue_syncs(ctx, linked).await;
}

/// Enqueue `{op: "sync", fileId}` for each file without a waiting sync job.
async fn enqueue_syncs(ctx: &Ctx, linked: Result<Vec<String>, sqlx::Error>) {
    let result: AppResult<()> = async {
        let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
        for file_id in linked? {
            let waiting = sqlx::query_scalar!(
                r#"SELECT EXISTS (
                    SELECT 1 FROM job WHERE type = 'DRIVE_SYNC' AND status IN ('PENDING', 'FAILED')
                        AND payload->>'fileId' = $1
                ) AS "waiting!""#,
                file_id
            )
            .fetch_one(&ctx.db)
            .await?;
            if !waiting {
                let payload = json!({ "op": "sync", "fileId": file_id });
                queue
                    .enqueue_raw(JobType::DriveSync, payload, DRIVE_MAX_ATTEMPTS)
                    .await?;
            }
        }
        Ok(())
    }
    .await;
    if let Err(err) = result {
        tracing::error!(error = %err, "failed to queue drive sync");
    }
}

/// Queue removal of a file's Drive copy (`queueDriveDelete`). Call it before the file row is
/// deleted: the link row cascades with it.
pub async fn queue_delete(ctx: &Ctx, file_id: &str) {
    if !ctx.config.google_drive_enabled() {
        return;
    }
    let result: AppResult<()> = async {
        let link = sqlx::query!(
            r#"SELECT "userId" AS user_id, "driveFileId" AS drive_file_id FROM drive_link WHERE "fileId" = $1"#,
            file_id
        )
        .fetch_optional(&ctx.db)
        .await?;
        if let Some(link) = link
            && let Some(drive_file_id) = link.drive_file_id
        {
            let payload = json!({ "op": "delete", "userId": link.user_id, "driveFileId": drive_file_id });
            JobQueue::new(ctx.db.clone(), ctx.redis.clone())
                .enqueue_raw(JobType::DriveSync, payload, DRIVE_MAX_ATTEMPTS)
                .await?;
        }
        Ok(())
    }
    .await;
    if let Err(err) = result {
        tracing::error!(error = %err, file_id, "failed to queue drive delete");
    }
}
