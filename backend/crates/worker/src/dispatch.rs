//! Job dispatch: one `match` arm per `JobType` (registration point, `RUST_MIGRATION.md` §9.4;
//! the `switch` in `worker.ts#main`).
//!
//! Every arm parses its typed payload first, so a malformed payload fails the attempt with a
//! clear message. The handlers themselves arrive with R10 (compression, bulk archives,
//! thumbnails), R9.3 (maintenance) and R11 (Drive sync, virus scans); until then their arm
//! returns [`NotImplemented`]. `JobType` mirrors the Postgres enum, so there is no unknown type
//! to handle here.

use anticloud_core::ctx::Ctx;
use anticloud_core::jobs::{
    BulkArchivePayload, CompressionPayload, DriveSyncPayload, JobPayload, ThumbnailPayload, TtlExpiryPayload,
    VirusScanPayload,
};
use anticloud_core::model::{Job, JobType};
use anyhow::Context;

/// The handler of this job type has not been ported yet.
#[derive(Debug, thiserror::Error)]
#[error("{0:?} jobs are not implemented yet")]
pub struct NotImplemented(pub JobType);

/// Run one claimed job and return its result JSON.
#[expect(
    clippy::unused_async,
    reason = "the R10/R11 handlers await; remove once one lands"
)]
pub async fn dispatch(_ctx: &Ctx, job: Job) -> anyhow::Result<serde_json::Value> {
    match job.kind {
        JobType::Compression => {
            let _payload: CompressionPayload = payload(&job)?;
            Err(NotImplemented(job.kind).into())
        }
        JobType::BulkArchive => {
            let _payload: BulkArchivePayload = payload(&job)?;
            Err(NotImplemented(job.kind).into())
        }
        JobType::Thumbnail => {
            let _payload: ThumbnailPayload = payload(&job)?;
            Err(NotImplemented(job.kind).into())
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
