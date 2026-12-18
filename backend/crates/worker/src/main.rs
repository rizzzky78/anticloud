//! `anticloud-worker` binary: drains the Redis job queue and runs the scheduled queue chores
//! (replaces `worker.ts`).
//!
//! Boot recovers jobs a previous process left behind, then starts the schedulers, one consumer
//! on the default lane per `WORKER_DEFAULT_CONCURRENCY` and `CLAMAV_SCAN_CONCURRENCY` consumers
//! on the scan lane. SIGTERM/Ctrl-C stops claiming; in-flight jobs get `SHUTDOWN_GRACE_SECONDS`
//! to finish. Every worker schedules the maintenance pass; its lock runs one at a time.

mod dispatch;
mod handlers;
mod runtime;
#[cfg(test)]
mod test_support;

use std::process::ExitCode;
use std::time::Duration;

use anticloud_core::config::{Config, WORKER_DEFAULT_MAX_CONNECTIONS};
use anticloud_core::ctx::Ctx;
use anticloud_core::jobs::{JobQueue, Lane};
use anticloud_core::model::Job;
use anticloud_core::shutdown::shutdown_signal;
use anticloud_core::telemetry::init_tracing;
use anyhow::Context;
use handlers::render::Renderer;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;

#[tokio::main]
async fn main() -> ExitCode {
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::FAILURE;
        }
    };
    if let Err(err) = init_tracing(&config) {
        eprintln!("{:#}", anyhow::Error::from(err));
        return ExitCode::FAILURE;
    }
    match run(config).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            tracing::error!(error = format!("{err:#}"), "worker stopped with an error");
            ExitCode::FAILURE
        }
    }
}

/// Recover, start consumers and schedulers, then drain on the shutdown signal.
async fn run(config: Config) -> anyhow::Result<()> {
    let ctx = Ctx::connect(config, WORKER_DEFAULT_MAX_CONNECTIONS)
        .context("failed to build infrastructure handles")?;
    let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());

    let recovered = queue
        .recover_abandoned()
        .await
        .context("failed to recover abandoned jobs")?;
    if recovered > 0 {
        tracing::info!(recovered, "recovered abandoned jobs");
    }

    let renderer =
        Renderer::new(&ctx.config, ctx.storage.clone()).context("failed to set up the preview renderers")?;
    let handler = {
        let ctx = ctx.clone();
        move |job: Job| {
            let ctx = ctx.clone();
            let renderer = renderer.clone();
            async move { dispatch::dispatch(&ctx, &renderer, job).await }
        }
    };
    let shutdown = CancellationToken::new();
    let mut tasks = JoinSet::new();
    runtime::spawn_schedulers(&mut tasks, &queue, &shutdown);
    runtime::spawn_maintenance(&mut tasks, &ctx, &shutdown);
    runtime::spawn_consumers(
        &mut tasks,
        &queue,
        Lane::Default,
        ctx.config.worker_default_concurrency,
        &handler,
        &shutdown,
    );
    // Scans stay below clamd's MaxThreads (bounded in-flight requests, as worker.ts does).
    runtime::spawn_consumers(
        &mut tasks,
        &queue,
        Lane::Scan,
        ctx.config.clamav_scan_concurrency,
        &handler,
        &shutdown,
    );
    tracing::info!("worker ready");

    shutdown_signal().await;
    shutdown.cancel();
    let grace = Duration::from_secs(ctx.config.shutdown_grace_seconds);
    if runtime::drain(&mut tasks, grace).await {
        tracing::info!("worker stopped");
    } else {
        tracing::warn!(
            grace_seconds = grace.as_secs(),
            "grace period ended with jobs still running; they are recovered on the next boot"
        );
    }
    Ok(())
}
