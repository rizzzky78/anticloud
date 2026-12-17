//! Tracing initialisation and Redis metric counters (R0.5; replaces the console logging and
//! the metric `INCR`s of `instrumentation.ts`).
//!
//! Output format and filter come from [`Config`] (`LOG_FORMAT`, `RUST_LOG`). Request ids are
//! attached to request spans by the API's middleware; everything logged inside a request
//! inherits them through the span.

use tracing_subscriber::EnvFilter;

use crate::config::{Config, LogFormat};
use crate::error::{AppError, AppResult};
use crate::redis::RedisHandle;

/// Install the global tracing subscriber. Call once, first thing after loading the config.
pub fn init_tracing(config: &Config) -> AppResult<()> {
    let filter = EnvFilter::try_new(&config.rust_log)
        .map_err(|err| AppError::internal(anyhow::anyhow!("RUST_LOG is invalid: {err}")))?;
    let builder = tracing_subscriber::fmt().with_env_filter(filter);
    let installed = match config.log_format {
        LogFormat::Json => builder
            .json()
            .flatten_event(true)
            .with_current_span(true)
            .try_init(),
        LogFormat::Pretty => builder.pretty().try_init(),
    };
    installed.map_err(|err| AppError::internal(anyhow::anyhow!("tracing init failed: {err}")))
}

/// Increment the Redis counter `metrics:<name>` without waiting for it.
///
/// Metrics must never slow down or fail the caller, so the `INCR` runs on its own task and a
/// failure is only logged at debug level. Must be called inside the Tokio runtime.
// ponytail: one short-lived task per increment; batch into a periodic flush if counters
// ever show up in profiles.
pub fn incr_metric(redis: &RedisHandle, name: &str) {
    let mut conn = redis.conn();
    let key = format!("metrics:{name}");
    tokio::spawn(async move {
        let result: Result<i64, _> = ::redis::cmd("INCR").arg(&key).query_async(&mut conn).await;
        if let Err(err) = result {
            tracing::debug!(key, error = %err, "metric increment failed");
        }
    });
}
