//! Job dispatch: one `match` arm per `JobType` (registration point, `RUST_MIGRATION.md` §9.4;
//! the `switch` in `worker.ts#main`).
//!
//! Every arm parses its typed payload first, so a malformed payload fails the attempt with a
//! clear message. Compression, bulk archives and thumbnails are R10's handlers, maintenance is
//! R9.3's, virus scans R11.2's and Drive sync R11.4's. `JobType` mirrors
//! the Postgres enum, so there is no unknown type to handle here.

use anticloud_core::ctx::Ctx;
use anticloud_core::drive::DriveJob;
use anticloud_core::jobs::{
    BulkArchivePayload, CompressionPayload, DriveSyncPayload, JobPayload, ThumbnailPayload, TtlExpiryPayload,
    VirusScanPayload, is_last_attempt,
};
use anticloud_core::maintenance;
use anticloud_core::model::{Job, JobType};
use anyhow::Context;

use crate::handlers::render::Renderer;
use crate::handlers::{archive, compression, drive, scan, thumbnail};

/// The handler of this job type has not been ported yet.
#[derive(Debug, thiserror::Error)]
#[error("{0:?} jobs are not implemented yet")]
pub struct NotImplemented(pub JobType);

/// Run one claimed job and return its result JSON.
pub async fn dispatch(ctx: &Ctx, renderer: &Renderer, job: Job) -> anyhow::Result<serde_json::Value> {
    match job.kind {
        JobType::Compression => {
            let payload: CompressionPayload = payload(&job)?;
            compression::compress_file(ctx, &payload.file_id).await
        }
        JobType::BulkArchive => {
            let payload: BulkArchivePayload = payload(&job)?;
            archive::build_bulk_archive(ctx, &job.id, &payload.file_ids, &payload.user_id).await
        }
        JobType::Thumbnail => {
            let payload: ThumbnailPayload = payload(&job)?;
            thumbnail::generate_thumbnail(ctx, renderer, &payload.file_id, is_last_attempt(&job)).await
        }
        JobType::DriveSync => {
            let payload: DriveSyncPayload = payload(&job)?;
            let drive_job: DriveJob =
                serde_json::from_value(payload.0).context("invalid DriveSync job payload")?;
            drive::run(ctx, drive_job).await
        }
        JobType::VirusScan => {
            let payload: VirusScanPayload = payload(&job)?;
            scan::scan_object(ctx, &payload.object_key, is_last_attempt(&job)).await
        }
        JobType::TtlExpiry => {
            let _payload: TtlExpiryPayload = payload(&job)?;
            let report = maintenance::run(ctx).await?;
            let mut result = serde_json::to_value(report)?;
            if let Some(fields) = result.as_object_mut() {
                fields.insert("success".to_owned(), true.into());
            }
            Ok(result)
        }
    }
}

/// Parse the job's payload JSON into its typed form.
fn payload<P: JobPayload>(job: &Job) -> anyhow::Result<P> {
    serde_json::from_value(job.payload.clone()).with_context(|| format!("invalid {:?} job payload", P::KIND))
}

#[cfg(test)]
mod tests {
    use ::redis::AsyncCommands;
    use anticloud_core::content::{queue_scan, queue_thumbnail};
    use anticloud_core::jobs::{JobQueue, Lane};
    use sqlx::PgPool;

    use super::*;
    use crate::test_support::{drop_bucket, test_ctx};

    /// The producers in `core::content` (uploads, replaces, restores) enqueue exactly what the
    /// handlers parse.
    #[sqlx::test(migrations = "../../migrations")]
    async fn handlers_parse_what_core_content_enqueues(db: PgPool) {
        let ctx = test_ctx(db, &[("CLAMAV_HOST", "clamav")]).await;
        queue_thumbnail(&ctx, "file-1", "image/png", 10, "a.png")
            .await
            .unwrap();
        queue_scan(&ctx, "files/2026/12/18/k").await.unwrap();

        let jobs = sqlx::query_scalar!(r#"SELECT id FROM job ORDER BY "createdAt""#)
            .fetch_all(&ctx.db)
            .await
            .unwrap();
        // The producers push onto the real lanes of the shared dev Redis: take our ids back off.
        let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
        for id in &jobs {
            for lane in Lane::ALL {
                let _: usize = ctx
                    .redis
                    .conn()
                    .lrem(&queue.keys(lane).queue, 0, id)
                    .await
                    .unwrap();
            }
        }

        assert_eq!(jobs.len(), 2);
        let thumbnail = Job::find(&ctx.db, &jobs[0]).await.unwrap().unwrap();
        assert_eq!(thumbnail.kind, JobType::Thumbnail);
        let parsed: ThumbnailPayload = payload(&thumbnail).unwrap();
        assert_eq!(parsed.file_id, "file-1");
        let scan = Job::find(&ctx.db, &jobs[1]).await.unwrap().unwrap();
        assert_eq!(scan.kind, JobType::VirusScan);
        let parsed: VirusScanPayload = payload(&scan).unwrap();
        assert_eq!(parsed.object_key, "files/2026/12/18/k");
        drop_bucket(&ctx.storage).await;
    }
}
