//! Redis/Dragonfly handles and the key-namespace convention (R0.4; port of `lib/redis.ts`).
//!
//! [`RedisHandle`] carries one auto-reconnecting multiplexed connection for ordinary commands
//! and the client to open dedicated connections for blocking commands (`BLMOVE`) and pub/sub,
//! which must not stall the shared one. Inside `core` the external crate is `::redis` because
//! this module shadows its name.

use std::fmt::Display;
use std::time::Duration;

use ::redis::aio::{ConnectionManager, ConnectionManagerConfig, MultiplexedConnection};
use secrecy::{ExposeSecret, SecretString};

use crate::error::{AppError, AppResult};

/// Connect timeout for every connection; Redis is on the private network, so a slow connect
/// means it is down.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Per-command response timeout of the shared connection (blocking commands use
/// [`RedisHandle::dedicated`]).
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(5);

/// Shared Redis access: cheap to clone, every clone uses the same connection.
#[derive(Clone)]
pub struct RedisHandle {
    /// Auto-reconnecting multiplexed connection for ordinary commands.
    pub manager: ConnectionManager,
    /// Client used to open dedicated connections.
    pub client: ::redis::Client,
}

impl std::fmt::Debug for RedisHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The client holds the URL, which may contain a password.
        f.debug_struct("RedisHandle").finish_non_exhaustive()
    }
}

impl RedisHandle {
    /// Build the client and the shared connection. Nothing connects until the first command
    /// (like Postgres, an outage at boot shows up in `/readyz` instead of a crash loop).
    /// Must be called inside the Tokio runtime.
    pub fn connect(redis_url: &SecretString) -> AppResult<Self> {
        let client = ::redis::Client::open(redis_url.expose_secret()).map_err(AppError::internal)?;
        let config = ConnectionManagerConfig::new()
            .set_connection_timeout(Some(CONNECT_TIMEOUT))
            .set_response_timeout(Some(RESPONSE_TIMEOUT));
        let manager =
            ConnectionManager::new_lazy_with_config(client.clone(), config).map_err(AppError::internal)?;
        Ok(Self { manager, client })
    }

    /// A clone of the shared connection, ready for `AsyncCommands`.
    #[must_use]
    pub fn conn(&self) -> ConnectionManager {
        self.manager.clone()
    }

    /// A new connection of its own, for blocking commands that would stall the shared one.
    pub async fn dedicated(&self) -> AppResult<MultiplexedConnection> {
        let config = ::redis::AsyncConnectionConfig::new()
            .set_connection_timeout(Some(CONNECT_TIMEOUT))
            .set_response_timeout(None);
        self.client
            .get_multiplexed_async_connection_with_config(&config)
            .await
            .map_err(AppError::internal)
    }

    /// Readiness probe: one `PING` round trip.
    pub async fn ping(&self) -> AppResult<()> {
        let _: String = ::redis::cmd("PING")
            .query_async(&mut self.conn())
            .await
            .map_err(AppError::internal)?;
        Ok(())
    }
}

/// Key namespaces (mirror of `NS` in `lib/redis.ts`). Every key starts with one of these so
/// ownership and invalidation stay predictable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Namespace {
    /// Better-Auth session state (read-only from Rust).
    Session,
    /// Resolved user-to-file permission decisions.
    Perm,
    /// Hot file metadata records.
    Filemeta,
    /// Per-user recent search results.
    Search,
    /// Background job queue and state.
    Job,
    /// Rate-limit windows.
    Ratelimit,
    /// Per-user storage usage totals.
    Usage,
    /// Per-user visible folder-path lists.
    Folders,
    /// Tag autocomplete results.
    Tags,
}

impl Namespace {
    /// The key prefix, without the trailing colon.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Session => "session",
            Self::Perm => "perm",
            Self::Filemeta => "filemeta",
            Self::Search => "search",
            Self::Job => "job",
            Self::Ratelimit => "ratelimit",
            Self::Usage => "usage",
            Self::Folders => "folders",
            Self::Tags => "tags",
        }
    }
}

/// Join a namespace and id parts into a colon-delimited key, like `redisKey` in
/// `lib/redis.ts`: `key(Namespace::Perm, &[&user_id, &file_id])` → `perm:<user>:<file>`.
#[must_use]
pub fn key(ns: Namespace, parts: &[&dyn Display]) -> String {
    let mut out = String::from(ns.as_str());
    for part in parts {
        out.push(':');
        out.push_str(&part.to_string());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_keys_like_redis_key() {
        assert_eq!(key(Namespace::Perm, &[&"u1", &"f1"]), "perm:u1:f1");
        assert_eq!(key(Namespace::Usage, &[&"u1"]), "usage:u1");
        assert_eq!(key(Namespace::Job, &[&"scan", &7]), "job:scan:7");
        assert_eq!(key(Namespace::Tags, &[]), "tags");
    }
}
