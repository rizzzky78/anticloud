//! Background job queue, wire-compatible with `lib/jobs.ts` (R9.1).
//!
//! The `job` row is the durable record; Redis lists are the live queue. Keys, payload JSON,
//! status machine, backoff and claim rules are byte-for-byte those of the TypeScript worker, so
//! jobs queued by TS before the cutover are drained by Rust and the reverse holds during a
//! rollback. Two lanes exist: `VIRUS_SCAN` jobs use `job:scan:*` so uploads are never held behind
//! slow compression, archive or thumbnail jobs; everything else uses the original `job:*` keys.
//!
//! Timestamps written here are bound from the process clock in UTC (`Utc::now().naive_utc()`),
//! exactly as Prisma did, so they never depend on the database session time zone.

use std::sync::Arc;

use ::redis::aio::MultiplexedConnection;
use ::redis::{AsyncCommands, Direction};
use chrono::Utc;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::{Job, JobStatus, JobType, Timestamp};
use crate::redis::{Namespace, RedisHandle};
use crate::scan::ScanPolicy;
use crate::telemetry::incr_metric;

/// `maxAttempts` of jobs enqueued without an explicit value (`enqueueJob` default; the column
/// default of 5 is never used by the application).
pub const DEFAULT_MAX_ATTEMPTS: i32 = 3;
/// `maxAttempts` of virus scans: eight attempts on the default backoff cover roughly 30
/// minutes, enough for a clamd container that is still downloading its signatures.
pub const SCAN_MAX_ATTEMPTS: i32 = 8;
/// How long one `BLMOVE` waits for work before the consumer loops (and notices shutdown).
pub const CLAIM_BLOCK_SECONDS: f64 = 5.0;
/// First retry delay; doubles per attempt.
const BASE_BACKOFF_MS: i64 = 15_000;
/// Longest retry delay.
const MAX_BACKOFF_MS: i64 = 15 * 60_000;
/// A RUNNING job untouched for this long was abandoned by a dead worker.
const STALE_RUNNING_MS: i64 = 30 * 60_000;
/// A PENDING/FAILED row unchanged for this long lost its Redis entry. Longer than the longest
/// backoff, so jobs legitimately waiting in a delayed set are left alone.
const STRANDED_MS: i64 = MAX_BACKOFF_MS + 5 * 60_000;
/// Delayed ids promoted per lane per pass.
const PROMOTE_BATCH: isize = 100;
/// Stranded rows re-queued per pass.
const REQUEUE_BATCH: i64 = 500;
/// `job.error` keeps at most this many characters.
const ERROR_MAX_CHARS: usize = 2000;

/// A queue lane, drained by its own consumers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lane {
    /// Every job type except `VIRUS_SCAN` (the pre-lane `job:*` keys).
    Default,
    /// `VIRUS_SCAN` only (`job:scan:*`).
    Scan,
}

impl Lane {
    /// Every lane, in the order TS iterates them.
    pub const ALL: [Self; 2] = [Self::Default, Self::Scan];

    /// The lane a job type is queued on.
    #[must_use]
    pub const fn of(kind: JobType) -> Self {
        match kind {
            JobType::VirusScan => Self::Scan,
            _ => Self::Default,
        }
    }

    /// Lane name for logs.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Scan => "scan",
        }
    }
}

/// The three Redis keys of one lane.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaneKeys {
    /// Ready-to-run job ids (FIFO list).
    pub queue: String,
    /// Ids a consumer has claimed and is processing (list).
    pub processing: String,
    /// Failed ids waiting for their backoff (sorted set, score = due time in ms).
    pub delayed: String,
}

/// A typed job payload: the JSON stored in `job.payload` for one [`JobType`].
///
/// Payloads are camelCase JSON exactly as `lib/jobs.ts` callers build them. Unknown fields are
/// accepted, so a payload written by a newer TS or Rust version still parses.
pub trait JobPayload: Serialize + DeserializeOwned {
    /// The job type this payload belongs to.
    const KIND: JobType;
}

/// `COMPRESSION`: build a gzip derivative of a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompressionPayload {
    /// Source file.
    pub file_id: String,
}

impl JobPayload for CompressionPayload {
    const KIND: JobType = JobType::Compression;
}

/// `BULK_ARCHIVE`: ZIP several files for one user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BulkArchivePayload {
    /// Requested files, in request order.
    pub file_ids: Vec<String>,
    /// Requester (access is re-checked at run time).
    pub user_id: String,
}

impl JobPayload for BulkArchivePayload {
    const KIND: JobType = JobType::BulkArchive;
}

/// `THUMBNAIL`: render a file's preview.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailPayload {
    /// File to preview.
    pub file_id: String,
}

impl JobPayload for ThumbnailPayload {
    const KIND: JobType = JobType::Thumbnail;
}

/// `VIRUS_SCAN`: scan one stored binary (verdicts apply by object key).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VirusScanPayload {
    /// Storage key of the binary.
    pub object_key: String,
}

impl JobPayload for VirusScanPayload {
    const KIND: JobType = JobType::VirusScan;
}

/// `TTL_EXPIRY`: one maintenance pass (`{}`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TtlExpiryPayload {}

impl JobPayload for TtlExpiryPayload {
    const KIND: JobType = JobType::TtlExpiry;
}

/// `DRIVE_SYNC`: `DriveJobPayload` of `lib/google-drive.ts`, kept as raw JSON until R11 types
/// it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct DriveSyncPayload(pub serde_json::Value);

impl JobPayload for DriveSyncPayload {
    const KIND: JobType = JobType::DriveSync;
}

/// Whether the claimed attempt is the last one before dead-lettering (handlers that give up
/// gracefully on their last try, like thumbnails and scans, use it).
#[must_use]
pub const fn is_last_attempt(job: &Job) -> bool {
    job.attempts + 1 >= job.max_attempts
}

/// Retry delay after `attempts` failures: `min(15 min, 15 s × 2^(attempts-1))`.
#[must_use]
pub fn backoff_ms(attempts: i32) -> i64 {
    // Clamped so the shift cannot overflow; 15 s << 6 already exceeds the cap.
    let exponent = attempts.saturating_sub(1).clamp(0, 16).unsigned_abs();
    (BASE_BACKOFF_MS << exponent).min(MAX_BACKOFF_MS)
}

/// Queue operations over the shared Postgres pool and Redis connection. Cheap to clone.
#[derive(Clone, Debug)]
pub struct JobQueue {
    db: PgPool,
    redis: RedisHandle,
    prefix: Arc<str>,
}

impl JobQueue {
    /// The production queue (`job:*` keys).
    #[must_use]
    pub fn new(db: PgPool, redis: RedisHandle) -> Self {
        Self::with_key_prefix(db, redis, Namespace::Job.as_str())
    }

    /// A queue whose keys start with `prefix` instead of `job`. Only for tests, which share one
    /// Redis and must not touch the real queue.
    #[must_use]
    pub fn with_key_prefix(db: PgPool, redis: RedisHandle, prefix: &str) -> Self {
        Self {
            db,
            redis,
            prefix: prefix.into(),
        }
    }

    /// Redis keys of `lane`: `job:queue|processing|delayed` and `job:scan:…`.
    #[must_use]
    pub fn keys(&self, lane: Lane) -> LaneKeys {
        let base = match lane {
            Lane::Default => self.prefix.to_string(),
            Lane::Scan => format!("{}:scan", self.prefix),
        };
        LaneKeys {
            queue: format!("{base}:queue"),
            processing: format!("{base}:processing"),
            delayed: format!("{base}:delayed"),
        }
    }

    /// A connection of its own for [`JobQueue::next_id`]: `BLMOVE` blocks, so it must not share
    /// the multiplexed connection every other command uses.
    pub async fn dedicated_connection(&self) -> AppResult<MultiplexedConnection> {
        self.redis.dedicated().await
    }

    /// Enqueue a job with the default attempt budget.
    pub async fn enqueue<P: JobPayload>(&self, payload: &P) -> AppResult<Job> {
        self.enqueue_raw(P::KIND, serde_json::to_value(payload)?, DEFAULT_MAX_ATTEMPTS)
            .await
    }

    /// Insert the row, then `RPUSH` its id onto the lane's queue (`enqueueJob`). A failed push
    /// is logged, not raised: the row is the truth and [`JobQueue::requeue_stranded`] picks it up.
    pub async fn enqueue_raw(
        &self,
        kind: JobType,
        payload: serde_json::Value,
        max_attempts: i32,
    ) -> AppResult<Job> {
        let job = sqlx::query_as!(
            Job,
            r#"INSERT INTO job (id, type, status, payload, "maxAttempts", "createdAt", "updatedAt")
            VALUES ($1, $2, 'PENDING', $3, $4, $5, $5)
            RETURNING id, type AS "kind: JobType", status AS "status: JobStatus", payload, attempts,
                "maxAttempts" AS max_attempts, result, error, "startedAt" AS started_at,
                "completedAt" AS completed_at, "createdAt" AS created_at, "updatedAt" AS updated_at"#,
            new_cuid(),
            kind as JobType,
            payload,
            max_attempts,
            now(),
        )
        .fetch_one(&self.db)
        .await?;

        let pushed: Result<usize, _> = self
            .redis
            .conn()
            .rpush(&self.keys(Lane::of(kind)).queue, &job.id)
            .await;
        if let Err(err) = pushed {
            tracing::warn!(job_id = %job.id, error = %err, "failed to queue job; it will be re-queued");
        }
        Ok(job)
    }

    /// Queue an antivirus scan of one stored binary (`queueScan` of `lib/scan.ts`). A no-op
    /// while scanning is off, so callers never check the policy themselves.
    pub async fn queue_scan(&self, policy: ScanPolicy, object_key: &str) -> AppResult<()> {
        if !policy.enabled {
            return Ok(());
        }
        let payload = VirusScanPayload {
            object_key: object_key.to_owned(),
        };
        self.enqueue_raw(
            JobType::VirusScan,
            serde_json::to_value(&payload)?,
            SCAN_MAX_ATTEMPTS,
        )
        .await?;
        Ok(())
    }

    /// Wait up to [`CLAIM_BLOCK_SECONDS`] for the next id of `lane`, moving it atomically into
    /// the lane's processing list (`BLMOVE queue processing LEFT RIGHT`), so a crash mid-job
    /// leaves a recoverable trace. `conn` must come from [`JobQueue::dedicated_connection`].
    pub async fn next_id(&self, conn: &mut MultiplexedConnection, lane: Lane) -> AppResult<Option<String>> {
        let keys = self.keys(lane);
        conn.blmove(
            &keys.queue,
            &keys.processing,
            Direction::Left,
            Direction::Right,
            CLAIM_BLOCK_SECONDS,
        )
        .await
        .map_err(AppError::internal)
    }

    /// Move a job from PENDING/FAILED to RUNNING. Returns the row only for the one caller that
    /// won, so a job queued twice (re-queue, retry racing a promotion) still runs once.
    pub async fn claim(&self, id: &str) -> AppResult<Option<Job>> {
        Ok(sqlx::query_as!(
            Job,
            r#"UPDATE job SET status = 'RUNNING', "startedAt" = $2
            WHERE id = $1 AND status IN ('PENDING', 'FAILED')
            RETURNING id, type AS "kind: JobType", status AS "status: JobStatus", payload, attempts,
                "maxAttempts" AS max_attempts, result, error, "startedAt" AS started_at,
                "completedAt" AS completed_at, "createdAt" AS created_at, "updatedAt" AS updated_at"#,
            id,
            now(),
        )
        .fetch_optional(&self.db)
        .await?)
    }

    /// Drop `id` from the lane's processing list once its attempt is over, whatever the outcome.
    pub async fn release(&self, lane: Lane, id: &str) -> AppResult<()> {
        let _: usize = self
            .redis
            .conn()
            .lrem(&self.keys(lane).processing, 1, id)
            .await
            .map_err(AppError::internal)?;
        Ok(())
    }

    /// Mark a job COMPLETED with its result (`completeJob`).
    pub async fn complete(&self, id: &str, result: serde_json::Value) -> AppResult<()> {
        let done = sqlx::query!(
            r#"UPDATE job SET status = 'COMPLETED', "completedAt" = $2, result = $3 WHERE id = $1"#,
            id,
            now(),
            result,
        )
        .execute(&self.db)
        .await?;
        if done.rows_affected() == 0 {
            return Err(AppError::not_found("Job not found"));
        }
        Ok(())
    }

    /// Record a failed attempt (`failJob`): `attempts + 1` in SQL so concurrent reports cannot
    /// lose one, `FAILED` with a backoff entry in the lane's delayed set, or `DEAD_LETTER` once
    /// the budget is spent. A missing row is ignored, as in TS.
    pub async fn fail(&self, id: &str, message: &str) -> AppResult<()> {
        incr_metric(&self.redis, "job_failures_total");
        let error: String = message.chars().take(ERROR_MAX_CHARS).collect();
        let row = sqlx::query!(
            r#"UPDATE job SET attempts = attempts + 1, error = $2,
                status = CASE WHEN attempts + 1 >= "maxAttempts"
                    THEN 'DEAD_LETTER'::"JobStatus" ELSE 'FAILED'::"JobStatus" END
            WHERE id = $1
            RETURNING attempts, status AS "status: JobStatus", type AS "kind: JobType""#,
            id,
            error,
        )
        .fetch_optional(&self.db)
        .await?;
        let Some(row) = row else { return Ok(()) };

        if row.status == JobStatus::Failed {
            let due = Utc::now().timestamp_millis() + backoff_ms(row.attempts);
            let _: usize = self
                .redis
                .conn()
                .zadd(&self.keys(Lane::of(row.kind)).delayed, id, due)
                .await
                .map_err(AppError::internal)?;
        }
        Ok(())
    }

    /// Reset a failed or dead-lettered job for a fresh round of attempts and queue it on its
    /// lane (`retryJob`, superadmin jobs console).
    pub async fn retry(&self, id: &str) -> AppResult<()> {
        let kind = sqlx::query_scalar!(
            r#"UPDATE job SET status = 'PENDING', attempts = 0, error = NULL WHERE id = $1
            RETURNING type AS "kind: JobType""#,
            id,
        )
        .fetch_optional(&self.db)
        .await?
        .ok_or_else(|| AppError::not_found("Job not found"))?;

        let keys = self.keys(Lane::of(kind));
        let mut conn = self.redis.conn();
        let _: usize = conn.zrem(&keys.delayed, id).await.map_err(AppError::internal)?;
        let _: usize = conn.rpush(&keys.queue, id).await.map_err(AppError::internal)?;
        Ok(())
    }

    /// Move delayed ids whose backoff has elapsed back onto their queue (`promoteDueJobs`).
    /// `ZREM` returns 1 only for the caller that removed the id, so racing workers never push
    /// it twice.
    pub async fn promote_due(&self) -> AppResult<u64> {
        let mut conn = self.redis.conn();
        let now_ms = Utc::now().timestamp_millis();
        let mut moved = 0;
        for lane in Lane::ALL {
            let keys = self.keys(lane);
            let due: Vec<String> = conn
                .zrangebyscore_limit(&keys.delayed, 0, now_ms, 0, PROMOTE_BATCH)
                .await
                .map_err(AppError::internal)?;
            for id in due {
                let removed: usize = conn.zrem(&keys.delayed, &id).await.map_err(AppError::internal)?;
                if removed == 1 {
                    let _: usize = conn.rpush(&keys.queue, &id).await.map_err(AppError::internal)?;
                    moved += 1;
                }
            }
        }
        Ok(moved)
    }

    /// Recover jobs abandoned by a dead worker (`recoverAbandonedJobs`): ids left in the
    /// processing lists go back to their queue (RUNNING rows reset to PENDING), and RUNNING rows
    /// older than 30 minutes are failed. Call once at worker boot.
    // ponytail: assumes one worker process, as TS does; booting a second worker while another
    // runs re-queues the other's in-flight ids. Per-consumer processing lists if that changes.
    pub async fn recover_abandoned(&self) -> AppResult<u64> {
        let mut conn = self.redis.conn();
        let mut recovered = 0;
        for lane in Lane::ALL {
            let keys = self.keys(lane);
            loop {
                let id: Option<String> = conn
                    .lmove(&keys.processing, &keys.queue, Direction::Left, Direction::Right)
                    .await
                    .map_err(AppError::internal)?;
                let Some(id) = id else { break };
                sqlx::query!(
                    r#"UPDATE job SET status = 'PENDING' WHERE id = $1 AND status = 'RUNNING'"#,
                    id
                )
                .execute(&self.db)
                .await?;
                recovered += 1;
            }
        }

        let cutoff = now() - chrono::Duration::milliseconds(STALE_RUNNING_MS);
        let stale = sqlx::query_scalar!(
            r#"SELECT id FROM job WHERE status = 'RUNNING' AND "startedAt" < $1"#,
            cutoff
        )
        .fetch_all(&self.db)
        .await?;
        for id in stale {
            self.fail(&id, "Job abandoned by worker (timed out)").await?;
            recovered += 1;
        }
        Ok(recovered)
    }

    /// Re-queue PENDING/FAILED jobs whose queue entry was lost (`requeueStrandedJobs`). Touches
    /// `updatedAt` so each one is pushed at most once per window; a duplicate queue entry is
    /// harmless because [`JobQueue::claim`] lets one consumer win.
    pub async fn requeue_stranded(&self) -> AppResult<u64> {
        let now = now();
        let cutoff = now - chrono::Duration::milliseconds(STRANDED_MS);
        // One statement instead of TS's select-then-update, so concurrent passes skip each
        // other's rows.
        let stranded = sqlx::query!(
            r#"UPDATE job SET "updatedAt" = $2
            WHERE id IN (
                SELECT id FROM job
                WHERE status IN ('PENDING', 'FAILED') AND "updatedAt" < $1
                LIMIT $3 FOR UPDATE SKIP LOCKED
            )
            RETURNING id, type AS "kind: JobType""#,
            cutoff,
            now,
            REQUEUE_BATCH,
        )
        .fetch_all(&self.db)
        .await?;

        let mut conn = self.redis.conn();
        for lane in Lane::ALL {
            let ids: Vec<&str> = stranded
                .iter()
                .filter(|row| Lane::of(row.kind) == lane)
                .map(|row| row.id.as_str())
                .collect();
            if !ids.is_empty() {
                let _: usize = conn
                    .rpush(&self.keys(lane).queue, ids)
                    .await
                    .map_err(AppError::internal)?;
            }
        }
        Ok(stranded.len() as u64)
    }

    /// Ids waiting in the ready queues of every lane (`queueDepth`, for metrics).
    pub async fn queue_depth(&self) -> AppResult<u64> {
        let mut conn = self.redis.conn();
        let mut depth = 0;
        for lane in Lane::ALL {
            let len: u64 = conn
                .llen(&self.keys(lane).queue)
                .await
                .map_err(AppError::internal)?;
            depth += len;
        }
        Ok(depth)
    }
}

/// Current UTC wall-clock time in the columns' `timestamp without time zone` form.
fn now() -> Timestamp {
    Utc::now().naive_utc()
}

#[cfg(test)]
mod tests {
    use secrecy::SecretString;
    use serde_json::json;

    use super::*;

    /// An empty list, for `assert_eq!` against Redis lists.
    const NONE: [&str; 0] = [];

    /// A queue on the test database and a random Redis key prefix (`TEST_REDIS_URL`).
    fn test_queue(db: PgPool) -> JobQueue {
        let url = std::env::var("TEST_REDIS_URL").expect("TEST_REDIS_URL must point at the dev Redis");
        let redis = RedisHandle::connect(&SecretString::from(url)).unwrap();
        JobQueue::with_key_prefix(db, redis, &format!("test:{}:job", new_cuid()))
    }

    async fn cleanup(queue: &JobQueue) {
        let mut conn = queue.redis.conn();
        for lane in Lane::ALL {
            let keys = queue.keys(lane);
            let _: usize = conn
                .del(&[keys.queue, keys.processing, keys.delayed])
                .await
                .unwrap();
        }
    }

    async fn list(queue: &JobQueue, key: &str) -> Vec<String> {
        queue.redis.conn().lrange(key, 0, -1).await.unwrap()
    }

    async fn score(queue: &JobQueue, lane: Lane, id: &str) -> Option<i64> {
        queue
            .redis
            .conn()
            .zscore(&queue.keys(lane).delayed, id)
            .await
            .unwrap()
    }

    #[test]
    fn backoff_doubles_from_15_seconds_up_to_15_minutes() {
        assert_eq!(backoff_ms(0), 15_000);
        assert_eq!(backoff_ms(1), 15_000);
        assert_eq!(backoff_ms(2), 30_000);
        assert_eq!(backoff_ms(3), 60_000);
        assert_eq!(backoff_ms(7), 900_000);
        assert_eq!(backoff_ms(i32::MAX), 900_000);
    }

    #[sqlx::test(migrations = false)]
    async fn production_keys_match_lib_jobs_ts(db: PgPool) {
        let redis = RedisHandle::connect(&SecretString::from("redis://unused".to_owned())).unwrap();
        let queue = JobQueue::new(db, redis);
        let keys = |q: &str, p: &str, d: &str| LaneKeys {
            queue: q.into(),
            processing: p.into(),
            delayed: d.into(),
        };
        assert_eq!(
            queue.keys(Lane::Default),
            keys("job:queue", "job:processing", "job:delayed")
        );
        assert_eq!(
            queue.keys(Lane::Scan),
            keys("job:scan:queue", "job:scan:processing", "job:scan:delayed")
        );
        assert_eq!(Lane::of(JobType::VirusScan), Lane::Scan);
        assert_eq!(Lane::of(JobType::Thumbnail), Lane::Default);
    }

    #[test]
    fn payloads_use_the_typescript_json_shapes() {
        let archive = BulkArchivePayload {
            file_ids: vec!["a".into()],
            user_id: "u".into(),
        };
        assert_eq!(
            serde_json::to_value(&archive).unwrap(),
            json!({"fileIds": ["a"], "userId": "u"})
        );
        assert_eq!(serde_json::to_value(TtlExpiryPayload {}).unwrap(), json!({}));
        let scan: VirusScanPayload =
            serde_json::from_value(json!({"objectKey": "k", "addedLater": 1})).unwrap();
        assert_eq!(scan.object_key, "k");
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_job_enqueued_by_typescript_is_claimed(db: PgPool) {
        let queue = test_queue(db.clone());
        // What `enqueueJob` does through Prisma: cuid1 id, explicit timestamps, RPUSH job:queue.
        let id = "cm4x9ykqv0000abcdxyz12345";
        sqlx::query!(
            r#"INSERT INTO job (id, type, status, payload, "maxAttempts", "createdAt", "updatedAt")
            VALUES ($1, 'COMPRESSION', 'PENDING', '{"fileId":"f1"}', 3, $2, $2)"#,
            id,
            now(),
        )
        .execute(&db)
        .await
        .unwrap();
        let _: usize = queue
            .redis
            .conn()
            .rpush(&queue.keys(Lane::Default).queue, id)
            .await
            .unwrap();

        let mut conn = queue.dedicated_connection().await.unwrap();
        assert_eq!(
            queue.next_id(&mut conn, Lane::Default).await.unwrap().as_deref(),
            Some(id)
        );
        assert_eq!(list(&queue, &queue.keys(Lane::Default).processing).await, [id]);
        let job = queue.claim(id).await.unwrap().unwrap();
        assert_eq!(job.status, JobStatus::Running);
        assert!(job.started_at.is_some());
        let payload: CompressionPayload = serde_json::from_value(job.payload).unwrap();
        assert_eq!(payload.file_id, "f1");

        queue.release(Lane::Default, id).await.unwrap();
        queue.complete(id, json!({"derivedFileId": "d1"})).await.unwrap();
        let done = Job::find(&db, id).await.unwrap().unwrap();
        assert_eq!(done.status, JobStatus::Completed);
        assert_eq!(done.result, Some(json!({"derivedFileId": "d1"})));
        assert_eq!(list(&queue, &queue.keys(Lane::Default).processing).await, NONE);
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn queue_scan_is_a_no_op_while_scanning_is_off(db: PgPool) {
        let queue = test_queue(db.clone());
        let off = ScanPolicy {
            enabled: false,
            strict: true,
        };
        queue.queue_scan(off, "files/k").await.unwrap();
        assert_eq!(queue.queue_depth().await.unwrap(), 0);

        let on = ScanPolicy { enabled: true, ..off };
        queue.queue_scan(on, "files/k").await.unwrap();
        let ids = list(&queue, &queue.keys(Lane::Scan).queue).await;
        let job = Job::find(&db, &ids[0]).await.unwrap().unwrap();
        assert_eq!(
            (job.kind, job.max_attempts),
            (JobType::VirusScan, SCAN_MAX_ATTEMPTS)
        );
        assert_eq!(job.payload, json!({"objectKey": "files/k"}));
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_double_queued_id_runs_once(db: PgPool) {
        let queue = test_queue(db);
        let job = queue
            .enqueue(&ThumbnailPayload { file_id: "f".into() })
            .await
            .unwrap();
        let _: usize = queue
            .redis
            .conn()
            .rpush(&queue.keys(Lane::Default).queue, &job.id)
            .await
            .unwrap();
        assert_eq!(queue.queue_depth().await.unwrap(), 2);

        let mut conn = queue.dedicated_connection().await.unwrap();
        let first = queue.next_id(&mut conn, Lane::Default).await.unwrap().unwrap();
        let second = queue.next_id(&mut conn, Lane::Default).await.unwrap().unwrap();
        assert_eq!(first, second);
        assert!(queue.claim(&first).await.unwrap().is_some());
        assert!(queue.claim(&second).await.unwrap().is_none());
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn three_failures_back_off_15_then_30_seconds_then_dead_letter(db: PgPool) {
        let queue = test_queue(db.clone());
        let job = queue
            .enqueue(&ThumbnailPayload { file_id: "f".into() })
            .await
            .unwrap();
        assert_eq!(job.max_attempts, DEFAULT_MAX_ATTEMPTS);

        for (attempt, delay) in [(1, 15_000), (2, 30_000)] {
            assert!(queue.claim(&job.id).await.unwrap().is_some());
            let before = Utc::now().timestamp_millis();
            queue.fail(&job.id, "boom").await.unwrap();
            let after = Utc::now().timestamp_millis();
            let due = score(&queue, Lane::Default, &job.id).await.unwrap();
            assert!(
                (before + delay..=after + delay).contains(&due),
                "attempt {attempt}: {due}"
            );
            let row = Job::find(&db, &job.id).await.unwrap().unwrap();
            assert_eq!((row.status, row.attempts), (JobStatus::Failed, attempt));
        }

        assert!(queue.claim(&job.id).await.unwrap().is_some());
        let _: usize = queue
            .redis
            .conn()
            .zrem(&queue.keys(Lane::Default).delayed, &job.id)
            .await
            .unwrap();
        queue.fail(&job.id, &"x".repeat(3000)).await.unwrap();
        let row = Job::find(&db, &job.id).await.unwrap().unwrap();
        assert_eq!((row.status, row.attempts), (JobStatus::DeadLetter, 3));
        assert_eq!(row.error.map(|e| e.len()), Some(ERROR_MAX_CHARS));
        assert_eq!(score(&queue, Lane::Default, &job.id).await, None);
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn retry_resets_attempts_and_requeues_on_the_scan_lane(db: PgPool) {
        let queue = test_queue(db.clone());
        let job = queue
            .enqueue_raw(JobType::VirusScan, json!({"objectKey": "k"}), 1)
            .await
            .unwrap();
        assert_eq!(
            list(&queue, &queue.keys(Lane::Scan).queue).await,
            [job.id.as_str()]
        );
        let _: Option<String> = queue
            .redis
            .conn()
            .lpop(&queue.keys(Lane::Scan).queue, None)
            .await
            .unwrap();
        assert!(queue.claim(&job.id).await.unwrap().is_some());
        queue.fail(&job.id, "clamd down").await.unwrap();
        assert_eq!(
            Job::find(&db, &job.id).await.unwrap().unwrap().status,
            JobStatus::DeadLetter
        );

        queue.retry(&job.id).await.unwrap();
        let row = Job::find(&db, &job.id).await.unwrap().unwrap();
        assert_eq!(
            (row.status, row.attempts, row.error),
            (JobStatus::Pending, 0, None)
        );
        assert_eq!(
            list(&queue, &queue.keys(Lane::Scan).queue).await,
            [job.id.as_str()]
        );
        assert_eq!(list(&queue, &queue.keys(Lane::Default).queue).await, NONE);
        assert!(queue.retry("missing").await.is_err());
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn promote_due_moves_only_elapsed_ids(db: PgPool) {
        let queue = test_queue(db);
        let keys = queue.keys(Lane::Default);
        let now_ms = Utc::now().timestamp_millis();
        let mut conn = queue.redis.conn();
        let _: usize = conn.zadd(&keys.delayed, "due", now_ms - 1).await.unwrap();
        let _: usize = conn.zadd(&keys.delayed, "later", now_ms + 60_000).await.unwrap();

        assert_eq!(queue.promote_due().await.unwrap(), 1);
        assert_eq!(list(&queue, &keys.queue).await, ["due"]);
        assert!(score(&queue, Lane::Default, "later").await.is_some());
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn recover_abandoned_requeues_processing_and_fails_stale_running(db: PgPool) {
        let queue = test_queue(db.clone());
        let crashed = queue
            .enqueue(&ThumbnailPayload { file_id: "a".into() })
            .await
            .unwrap();
        let stale = queue
            .enqueue(&ThumbnailPayload { file_id: "b".into() })
            .await
            .unwrap();
        let mut conn = queue.dedicated_connection().await.unwrap();
        for _ in 0..2 {
            let id = queue.next_id(&mut conn, Lane::Default).await.unwrap().unwrap();
            queue.claim(&id).await.unwrap().unwrap();
        }
        // `stale` finished its Redis bookkeeping but its row stayed RUNNING for an hour.
        queue.release(Lane::Default, &stale.id).await.unwrap();
        sqlx::query!(
            r#"UPDATE job SET "startedAt" = $2 WHERE id = $1"#,
            stale.id,
            now() - chrono::Duration::hours(1),
        )
        .execute(&db)
        .await
        .unwrap();

        assert_eq!(queue.recover_abandoned().await.unwrap(), 2);
        let keys = queue.keys(Lane::Default);
        assert_eq!(list(&queue, &keys.queue).await, [crashed.id.as_str()]);
        assert_eq!(list(&queue, &keys.processing).await, NONE);
        assert_eq!(
            Job::find(&db, &crashed.id).await.unwrap().unwrap().status,
            JobStatus::Pending
        );
        let row = Job::find(&db, &stale.id).await.unwrap().unwrap();
        assert_eq!((row.status, row.attempts), (JobStatus::Failed, 1));
        assert!(score(&queue, Lane::Default, &stale.id).await.is_some());
        cleanup(&queue).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn requeue_stranded_pushes_old_waiting_rows_once(db: PgPool) {
        let queue = test_queue(db.clone());
        let lost = queue
            .enqueue(&VirusScanPayload {
                object_key: "k".into(),
            })
            .await
            .unwrap();
        let _recent = queue
            .enqueue(&ThumbnailPayload { file_id: "f".into() })
            .await
            .unwrap();
        cleanup(&queue).await;
        sqlx::query!(
            r#"UPDATE job SET "updatedAt" = $2 WHERE id = $1"#,
            lost.id,
            now() - chrono::Duration::hours(1),
        )
        .execute(&db)
        .await
        .unwrap();

        assert_eq!(queue.requeue_stranded().await.unwrap(), 1);
        assert_eq!(
            list(&queue, &queue.keys(Lane::Scan).queue).await,
            [lost.id.as_str()]
        );
        assert_eq!(list(&queue, &queue.keys(Lane::Default).queue).await, NONE);
        assert_eq!(
            queue.requeue_stranded().await.unwrap(),
            0,
            "updatedAt was touched"
        );
        cleanup(&queue).await;
    }
}
