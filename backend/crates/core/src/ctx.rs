//! `Ctx`, the bundle of process-wide handles passed to services (R0.5; `RUST_MIGRATION.md`
//! §7.2).
//!
//! Built once per process by [`Ctx::connect`] and cloned freely: everything inside is an
//! `Arc` or a pool. There are no global connection singletons.

use std::sync::Arc;

use sqlx::PgPool;

use crate::config::Config;
use crate::db;
use crate::error::AppResult;
use crate::redis::RedisHandle;
use crate::storage::Storage;

/// Process-wide handles, cheap to clone.
#[derive(Clone, Debug)]
pub struct Ctx {
    /// Validated configuration.
    pub config: Arc<Config>,
    /// PostgreSQL pool.
    pub db: PgPool,
    /// Redis access.
    pub redis: RedisHandle,
    /// Object storage.
    pub storage: Storage,
}

impl Ctx {
    /// Build every handle from the config. `default_max_connections` applies when
    /// `DATABASE_MAX_CONNECTIONS` is unset (each binary has its own default, see
    /// [`crate::config::API_DEFAULT_MAX_CONNECTIONS`]). Postgres and Redis both connect lazily,
    /// so this does no I/O and a dependency outage at boot is reported by readiness instead of
    /// failing the process. Must be called inside the Tokio runtime.
    pub fn connect(config: Config, default_max_connections: u32) -> AppResult<Self> {
        let db = db::connect(
            &config.database_url,
            config.database_max_connections.unwrap_or(default_max_connections),
        )?;
        let redis = RedisHandle::connect(&config.redis_url)?;
        let storage = Storage::new(&config.minio);
        Ok(Self {
            config: Arc::new(config),
            db,
            redis,
            storage,
        })
    }
}
