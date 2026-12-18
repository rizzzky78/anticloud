//! Consumers, schedulers and graceful drain (R9.2; the runtime half of `worker.ts` and
//! `consumeJobs` in `lib/jobs.ts`).
//!
//! Every consumer is a task with its own blocking Redis connection that claims one job at a time
//! and runs its handler in place. On shutdown the consumers stop claiming and finish the job in
//! hand; the caller gives them [`drain`]'s grace period. A job still running after that keeps its
//! id in the lane's processing list and its row RUNNING, and the next boot's
//! `recover_abandoned` re-queues it: the same path as a crash.

use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::time::Duration;

use anticloud_core::ctx::Ctx;
use anticloud_core::error::AppResult;
use anticloud_core::jobs::{JobQueue, Lane};
use anticloud_core::maintenance;
use anticloud_core::model::Job;
use futures::FutureExt;
use tokio::task::JoinSet;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_util::sync::CancellationToken;

/// Pause after a consumer error (Redis or Postgres down) before it tries again.
const LOOP_ERROR_PAUSE: Duration = Duration::from_secs(5);
/// How often delayed (backoff) jobs are promoted.
const PROMOTE_INTERVAL: Duration = Duration::from_secs(5);
/// How often jobs that lost their queue entry are re-queued.
const REQUEUE_INTERVAL: Duration = Duration::from_mins(5);
/// The first maintenance pass waits this long after boot, letting the worker settle.
const MAINTENANCE_FIRST_RUN: Duration = Duration::from_secs(30);
/// How often the maintenance pass runs after that.
const MAINTENANCE_INTERVAL: Duration = Duration::from_mins(15);

/// Error text recorded for a job whose handler panicked.
pub const PANIC_MESSAGE: &str = "Job handler panicked";

/// Runs one claimed job and returns its result JSON (stored in `job.result`). An `Err` fails the
/// attempt with the error's message, like a thrown `Error` in `worker.ts`.
pub trait Handler: Clone + Send + Sync + 'static {
    /// Run `job`.
    fn run(&self, job: Job) -> impl Future<Output = anyhow::Result<serde_json::Value>> + Send;
}

impl<F, Fut> Handler for F
where
    F: Fn(Job) -> Fut + Clone + Send + Sync + 'static,
    Fut: Future<Output = anyhow::Result<serde_json::Value>> + Send,
{
    fn run(&self, job: Job) -> impl Future<Output = anyhow::Result<serde_json::Value>> + Send {
        self(job)
    }
}

/// Start `concurrency` consumers on `lane`.
pub fn spawn_consumers<H: Handler>(
    tasks: &mut JoinSet<()>,
    queue: &JobQueue,
    lane: Lane,
    concurrency: u32,
    handler: &H,
    shutdown: &CancellationToken,
) {
    tracing::info!(lane = lane.name(), concurrency, "listening for jobs");
    for _ in 0..concurrency {
        tasks.spawn(consume(queue.clone(), lane, handler.clone(), shutdown.clone()));
    }
}

/// Start the periodic queue chores of `worker.ts#startSchedulers`: promotion every 5 s and the
/// stranded re-queue every 5 min, each first firing one period after boot (like `setInterval`).
pub fn spawn_schedulers(tasks: &mut JoinSet<()>, queue: &JobQueue, shutdown: &CancellationToken) {
    let promote = queue.clone();
    tasks.spawn(every(
        PROMOTE_INTERVAL,
        PROMOTE_INTERVAL,
        shutdown.clone(),
        move || {
            let queue = promote.clone();
            async move {
                if let Err(err) = queue.promote_due().await {
                    tracing::error!(error = %err, "promoting delayed jobs failed");
                }
            }
        },
    ));
    let requeue = queue.clone();
    tasks.spawn(every(
        REQUEUE_INTERVAL,
        REQUEUE_INTERVAL,
        shutdown.clone(),
        move || {
            let queue = requeue.clone();
            async move {
                match queue.requeue_stranded().await {
                    Ok(0) => {}
                    Ok(count) => tracing::info!(count, "re-queued stranded jobs"),
                    Err(err) => tracing::error!(error = %err, "re-queueing stranded jobs failed"),
                }
            }
        },
    ));
}

/// Start the maintenance pass (R9.3): 30 s after boot, then every 15 min. Every worker schedules
/// it; the pass's Redis lock lets one of them run at a time.
pub fn spawn_maintenance(tasks: &mut JoinSet<()>, ctx: &Ctx, shutdown: &CancellationToken) {
    let ctx = ctx.clone();
    tasks.spawn(every(
        MAINTENANCE_FIRST_RUN,
        MAINTENANCE_INTERVAL,
        shutdown.clone(),
        move || {
            let ctx = ctx.clone();
            async move {
                match maintenance::run(&ctx).await {
                    Ok(r)
                        if r.ran
                            && (r.expired > 0
                                || r.purged > 0
                                || r.archives_removed > 0
                                || r.orphans_removed > 0) =>
                    {
                        tracing::info!(
                            expired = r.expired,
                            purged = r.purged,
                            archives = r.archives_removed,
                            orphans = r.orphans_removed,
                            "maintenance pass done"
                        );
                    }
                    Ok(_) => {}
                    Err(err) => tracing::error!(error = %err, "maintenance pass failed"),
                }
            }
        },
    ));
}

/// Wait for every task to finish, at most `grace`. Returns `false` when the grace period ran out;
/// the remaining tasks are aborted and their jobs are left for the next boot to recover.
pub async fn drain(tasks: &mut JoinSet<()>, grace: Duration) -> bool {
    let joined = tokio::time::timeout(grace, async {
        while let Some(result) = tasks.join_next().await {
            if let Err(err) = result {
                tracing::error!(error = %err, "worker task ended abnormally");
            }
        }
    })
    .await;
    if joined.is_err() {
        tasks.abort_all();
    }
    joined.is_ok()
}

/// Run `tick` after `first`, then every `period`, until shutdown.
async fn every<F, Fut>(first: Duration, period: Duration, shutdown: CancellationToken, mut tick: F)
where
    F: FnMut() -> Fut,
    Fut: Future<Output = ()>,
{
    let mut interval = tokio::time::interval_at(Instant::now() + first, period);
    interval.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            () = shutdown.cancelled() => break,
            _ = interval.tick() => tick().await,
        }
    }
}

/// One consumer loop (`consumeLoop`). Errors never end it: it logs, pauses and reconnects.
async fn consume<H: Handler>(queue: JobQueue, lane: Lane, handler: H, shutdown: CancellationToken) {
    let mut conn = None;
    while !shutdown.is_cancelled() {
        if let Err(err) = consume_one(&queue, lane, &handler, &shutdown, &mut conn).await {
            tracing::error!(lane = lane.name(), error = %err, "worker loop error");
            conn = None;
            tokio::select! {
                () = shutdown.cancelled() => break,
                () = tokio::time::sleep(LOOP_ERROR_PAUSE) => {}
            }
        }
    }
}

/// Wait for one id and run it. Shutdown interrupts only the wait, never a running job; a
/// `BLMOVE` cut short by shutdown is aborted by Redis when the connection closes.
async fn consume_one<H: Handler>(
    queue: &JobQueue,
    lane: Lane,
    handler: &H,
    shutdown: &CancellationToken,
    conn: &mut Option<::redis::aio::MultiplexedConnection>,
) -> AppResult<()> {
    if conn.is_none() {
        *conn = Some(queue.dedicated_connection().await?);
    }
    let Some(blocking) = conn.as_mut() else {
        return Ok(());
    };
    let id = tokio::select! {
        () = shutdown.cancelled() => return Ok(()),
        id = queue.next_id(blocking, lane) => id?,
    };
    let Some(id) = id else { return Ok(()) };

    let outcome = run_claimed(queue, &id, handler).await;
    // Released whatever happened (`finally` in TS); a release failure surfaces after the outcome.
    let released = queue.release(lane, &id).await;
    outcome.and(released)
}

/// Claim `id` and run it; the attempt ends COMPLETED or failed. Lost claims (missing, already
/// running or finished) are skipped.
async fn run_claimed<H: Handler>(queue: &JobQueue, id: &str, handler: &H) -> AppResult<()> {
    let Some(job) = queue.claim(id).await? else {
        return Ok(());
    };
    let kind = job.kind;
    tracing::info!(job_id = id, ?kind, "processing job");
    match AssertUnwindSafe(handler.run(job)).catch_unwind().await {
        Ok(Ok(result)) => queue.complete(id, result).await,
        Ok(Err(err)) => {
            tracing::warn!(job_id = id, ?kind, error = format!("{err:#}"), "job failed");
            queue.fail(id, &err.to_string()).await
        }
        Err(_) => {
            tracing::error!(job_id = id, ?kind, "job handler panicked");
            queue.fail(id, PANIC_MESSAGE).await
        }
    }
}

#[cfg(test)]
mod tests {
    use anticloud_core::ids::new_cuid;
    use anticloud_core::jobs::CompressionPayload;
    use anticloud_core::model::JobStatus;
    use anticloud_core::redis::RedisHandle;
    use redis::AsyncCommands;
    use secrecy::SecretString;
    use serde_json::json;
    use sqlx::PgPool;

    use super::*;

    fn test_queue(db: PgPool) -> (JobQueue, RedisHandle) {
        let url = std::env::var("TEST_REDIS_URL").expect("TEST_REDIS_URL must point at the dev Redis");
        let redis = RedisHandle::connect(&SecretString::from(url)).unwrap();
        let queue = JobQueue::with_key_prefix(db, redis.clone(), &format!("test:{}:job", new_cuid()));
        (queue, redis)
    }

    async fn cleanup(queue: &JobQueue, redis: &RedisHandle) {
        for lane in Lane::ALL {
            let keys = queue.keys(lane);
            let _: usize = redis
                .conn()
                .del(&[keys.queue, keys.processing, keys.delayed])
                .await
                .unwrap();
        }
    }

    /// Poll the row until `done` holds (at most 15 s).
    async fn wait_for(db: &PgPool, id: &str, done: impl Fn(&Job) -> bool) -> Job {
        for _ in 0..150 {
            let job = Job::find(db, id).await.unwrap().unwrap();
            if done(&job) {
                return job;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("job {id} never reached the expected state");
    }

    async fn enqueue(queue: &JobQueue, file_id: &str) -> String {
        queue
            .enqueue(&CompressionPayload {
                file_id: file_id.into(),
            })
            .await
            .unwrap()
            .id
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn shutdown_leaves_a_running_job_for_the_next_boot(db: PgPool) {
        let (queue, redis) = test_queue(db.clone());
        let id = enqueue(&queue, "slow").await;

        let slow = |_job: Job| async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            anyhow::Ok(json!({}))
        };
        let shutdown = CancellationToken::new();
        let mut tasks = JoinSet::new();
        spawn_consumers(&mut tasks, &queue, Lane::Default, 1, &slow, &shutdown);
        wait_for(&db, &id, |job| job.status == JobStatus::Running).await;

        shutdown.cancel();
        let started = std::time::Instant::now();
        assert!(
            !drain(&mut tasks, Duration::from_secs(5)).await,
            "grace must run out"
        );
        assert!(started.elapsed() < Duration::from_secs(10));
        let processing: Vec<String> = redis
            .conn()
            .lrange(&queue.keys(Lane::Default).processing, 0, -1)
            .await
            .unwrap();
        assert_eq!(processing, [id.as_str()]);
        assert_eq!(
            Job::find(&db, &id).await.unwrap().unwrap().status,
            JobStatus::Running
        );

        // Next boot: recover, then a healthy handler finishes the job.
        assert_eq!(queue.recover_abandoned().await.unwrap(), 1);
        let quick = |_job: Job| async { anyhow::Ok(json!({"rerun": true})) };
        let shutdown = CancellationToken::new();
        let mut tasks = JoinSet::new();
        spawn_consumers(&mut tasks, &queue, Lane::Default, 1, &quick, &shutdown);
        let done = wait_for(&db, &id, |job| job.status == JobStatus::Completed).await;
        assert_eq!(done.result, Some(json!({"rerun": true})));
        shutdown.cancel();
        assert!(drain(&mut tasks, Duration::from_secs(10)).await);
        cleanup(&queue, &redis).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_panicking_handler_fails_the_job_and_the_loop_continues(db: PgPool) {
        let (queue, redis) = test_queue(db.clone());
        let boom = enqueue(&queue, "boom").await;
        let fine = enqueue(&queue, "fine").await;

        let handler = |job: Job| async move {
            assert_ne!(job.payload["fileId"], "boom", "handler exploded");
            anyhow::Ok(json!({"ok": true}))
        };
        let shutdown = CancellationToken::new();
        let mut tasks = JoinSet::new();
        spawn_consumers(&mut tasks, &queue, Lane::Default, 1, &handler, &shutdown);

        wait_for(&db, &fine, |job| job.status == JobStatus::Completed).await;
        let failed = Job::find(&db, &boom).await.unwrap().unwrap();
        assert_eq!(failed.status, JobStatus::Failed);
        assert_eq!(failed.attempts, 1);
        assert_eq!(failed.error.as_deref(), Some(PANIC_MESSAGE));
        shutdown.cancel();
        assert!(drain(&mut tasks, Duration::from_secs(10)).await);
        cleanup(&queue, &redis).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_handler_error_is_recorded_as_a_failed_attempt(db: PgPool) {
        let (queue, redis) = test_queue(db.clone());
        let id = enqueue(&queue, "x").await;
        let handler =
            |_job: Job| async { Err::<serde_json::Value, _>(anyhow::anyhow!("storage unreachable")) };
        let shutdown = CancellationToken::new();
        let mut tasks = JoinSet::new();
        spawn_consumers(&mut tasks, &queue, Lane::Default, 1, &handler, &shutdown);

        let failed = wait_for(&db, &id, |job| job.status == JobStatus::Failed).await;
        assert_eq!(failed.error.as_deref(), Some("storage unreachable"));
        shutdown.cancel();
        assert!(drain(&mut tasks, Duration::from_secs(10)).await);
        cleanup(&queue, &redis).await;
    }
}
