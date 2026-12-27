//! Google Drive mirror (R11.4; port of `lib/google-drive.ts` and `actions/google-drive.ts`).
//!
//! A `drive_link` row says "this file has a copy in its linker's Drive". Every change is
//! cascaded by one idempotent `DRIVE_SYNC` job that makes the Drive copy match the file as it is
//! now, so retries, duplicates and out-of-order events are harmless. Deletes carry the Drive id
//! in the payload because the link row is gone by the time the job runs.
//!
//! - [`google`]: stored OAuth tokens (refresh, revoke) and the Drive v3 REST client.
//! - [`service`]: the account and per-file operations behind `/api/v1/drive` and
//!   `/api/v1/files/{id}/drive`.
//! - The enqueue hooks below, fired by file and folder mutations. They are no-ops while Drive is
//!   not configured and never fail their caller: a lost sync is repaired by the next change, a
//!   lost delete leaves a stray Drive copy.
//!
//! The reconcile itself runs in the worker (`worker::handlers::drive`).

pub mod google;
pub mod service;

use serde::{Deserialize, Serialize};

use crate::ctx::Ctx;
use crate::error::AppResult;
use crate::jobs::JobQueue;
use crate::model::{JobType, Timestamp};

pub use google::{DriveClient, DriveConnection, DriveError};

/// `DRIVE_SYNC` payload (`DriveJobPayload`): `{op: "sync", fileId}` or
/// `{op: "delete", userId, driveFileId}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum DriveJob {
    /// Reconcile the Drive copy of one linked file.
    Sync {
        /// The linked file.
        file_id: String,
    },
    /// Remove a Drive copy whose link is already gone.
    Delete {
        /// Whose Drive holds the copy.
        user_id: String,
        /// The Drive file to delete.
        drive_file_id: String,
    },
}

/// Attempt budget of Drive jobs (`maxAttempts: 6`).
const DRIVE_MAX_ATTEMPTS: i32 = 6;

/// Queue a sync for every linked file among `file_ids` (`queueDriveSyncFiles`). Returns how many
/// were queued; files whose sync already waits are not queued again.
pub async fn queue_sync_files(ctx: &Ctx, file_ids: &[&str]) -> usize {
    if !ctx.config.google_drive_enabled() || file_ids.is_empty() {
        return 0;
    }
    let ids: Vec<String> = file_ids.iter().map(|id| (*id).to_owned()).collect();
    let linked = sqlx::query_scalar!(
        r#"SELECT "fileId" FROM drive_link WHERE "fileId" = ANY($1)"#,
        &ids
    )
    .fetch_all(&ctx.db)
    .await;
    enqueue_syncs(ctx, linked).await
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

/// Queue a sync for every linked file trashed at exactly `deleted_at` (the TTL expiry pass,
/// `queueDriveSync({ file: { deletedAt: now } })`).
pub async fn queue_sync_trashed_at(ctx: &Ctx, deleted_at: Timestamp) {
    if !ctx.config.google_drive_enabled() {
        return;
    }
    let linked = sqlx::query_scalar!(
        r#"SELECT l."fileId" FROM drive_link l JOIN file f ON f.id = l."fileId" WHERE f."deletedAt" = $1"#,
        deleted_at
    )
    .fetch_all(&ctx.db)
    .await;
    enqueue_syncs(ctx, linked).await;
}

/// Enqueue one Drive job with the Drive attempt budget.
pub(crate) async fn enqueue(queue: &JobQueue, job: &DriveJob) -> AppResult<()> {
    let payload = serde_json::to_value(job)?;
    queue
        .enqueue_raw(JobType::DriveSync, payload, DRIVE_MAX_ATTEMPTS)
        .await?;
    Ok(())
}

/// Enqueue `{op: "sync", fileId}` for each file without a waiting sync job; returns how many.
async fn enqueue_syncs(ctx: &Ctx, linked: Result<Vec<String>, sqlx::Error>) -> usize {
    let mut queued = 0;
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
                enqueue(&queue, &DriveJob::Sync { file_id }).await?;
                queued += 1;
            }
        }
        Ok(())
    }
    .await;
    if let Err(err) = result {
        tracing::error!(error = %err, "failed to queue drive sync");
    }
    queued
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
            let job = DriveJob::Delete {
                user_id: link.user_id,
                drive_file_id,
            };
            enqueue(&JobQueue::new(ctx.db.clone(), ctx.redis.clone()), &job).await?;
        }
        Ok(())
    }
    .await;
    if let Err(err) = result {
        tracing::error!(error = %err, file_id, "failed to queue drive delete");
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::DriveJob;

    #[test]
    fn job_payloads_match_the_ts_shapes() {
        let sync = DriveJob::Sync { file_id: "f1".into() };
        assert_eq!(
            serde_json::to_value(&sync).unwrap(),
            json!({ "op": "sync", "fileId": "f1" })
        );
        let delete = DriveJob::Delete {
            user_id: "u1".into(),
            drive_file_id: "d1".into(),
        };
        let value = json!({ "op": "delete", "userId": "u1", "driveFileId": "d1" });
        assert_eq!(serde_json::to_value(&delete).unwrap(), value);
        assert_eq!(serde_json::from_value::<DriveJob>(value).unwrap(), delete);
        assert!(serde_json::from_value::<DriveJob>(json!({ "op": "move", "fileId": "f1" })).is_err());
    }
}
