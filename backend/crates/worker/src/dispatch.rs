//! Job dispatch: one `match` arm per `JobType` (registration point, `RUST_MIGRATION.md` §9.4;
//! the `switch` in `worker.ts#main`).
//!
//! Every arm parses its typed payload first, so a malformed payload fails the attempt with a
//! clear message. Compression, bulk archives and thumbnails are R10's handlers; maintenance
//! (R9.3) and Drive sync / virus scans (R11) still return [`NotImplemented`]. `JobType` mirrors
//! the Postgres enum, so there is no unknown type to handle here.

use anticloud_core::ctx::Ctx;
use anticloud_core::jobs::{
    BulkArchivePayload, CompressionPayload, DriveSyncPayload, JobPayload, ThumbnailPayload, TtlExpiryPayload,
    VirusScanPayload, is_last_attempt,
};
use anticloud_core::model::{Job, JobType};
use anyhow::Context;

use crate::handlers::render::Renderer;
use crate::handlers::{archive, compression, thumbnail};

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
            let _payload: DriveSyncPayload = payload(&job)?;
            Err(NotImplemented(job.kind).into())
        }
        JobType::VirusScan => {
            let _payload: VirusScanPayload = payload(&job)?;
            Err(NotImplemented(job.kind).into())
        }
        JobType::TtlExpiry => {
            let _payload: TtlExpiryPayload = payload(&job)?;
            Err(NotImplemented(job.kind).into())
        }
    }
}

/// Parse the job's payload JSON into its typed form.
fn payload<P: JobPayload>(job: &Job) -> anyhow::Result<P> {
    serde_json::from_value(job.payload.clone()).with_context(|| format!("invalid {:?} job payload", P::KIND))
}
