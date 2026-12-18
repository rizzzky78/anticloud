//! `anticloud-worker` binary: drains the Redis job queue and runs scheduled
//! maintenance (replaces `worker.ts`).
//!
//! R0 boots the shared plumbing (config, tracing, handles) and idles until SIGTERM/Ctrl-C;
//! the consumer and scheduler arrive with R9.2 and will drain within
//! `SHUTDOWN_GRACE_SECONDS`.

mod dispatch;
mod handlers;

use std::process::ExitCode;

use anticloud_core::config::{Config, WORKER_DEFAULT_MAX_CONNECTIONS};
use anticloud_core::ctx::Ctx;
use anticloud_core::shutdown::shutdown_signal;
use anticloud_core::telemetry::init_tracing;
use anyhow::Context;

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

/// Build the handles, report ready, wait for the shutdown signal.
async fn run(config: Config) -> anyhow::Result<()> {
    let _ctx = Ctx::connect(config, WORKER_DEFAULT_MAX_CONNECTIONS)
        .context("failed to build infrastructure handles")?;
    tracing::info!("worker ready");
    shutdown_signal().await;
    tracing::info!("worker stopped");
    Ok(())
}
