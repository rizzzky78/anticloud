//! `anticloud-cli cache flush`: drop the derived cache namespaces at cutover and rollback
//! (`RUST_MIGRATION.md` R13 §2 step 5, §3 step 3), so cache entries written by one stack never
//! reach the other.
//!
//! Only the six rebuildable caches can be named. `session:`, `ratelimit:`, `job:`, `share:` and
//! `metrics:` are not representable here, so a typo cannot wipe sessions or the job queue, and
//! Redis is never flushed wholesale (§12.2).

use anticloud_core::redis::{Namespace, RedisHandle};
use clap::{Subcommand, ValueEnum};

/// Keys requested per `SCAN` round trip.
const SCAN_COUNT: usize = 500;

/// A cache namespace that is safe to drop: every entry is rebuilt on the next read.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum CacheNamespace {
    /// Resolved permission decisions.
    Perm,
    /// File metadata records.
    Filemeta,
    /// Search results and the search epoch.
    Search,
    /// Storage usage totals.
    Usage,
    /// Visible folder-path lists.
    Folders,
    /// Tag autocomplete results.
    Tags,
}

impl CacheNamespace {
    /// The Redis namespace this maps to.
    const fn namespace(self) -> Namespace {
        match self {
            Self::Perm => Namespace::Perm,
            Self::Filemeta => Namespace::Filemeta,
            Self::Search => Namespace::Search,
            Self::Usage => Namespace::Usage,
            Self::Folders => Namespace::Folders,
            Self::Tags => Namespace::Tags,
        }
    }
}

/// `cache` subcommands.
#[derive(Debug, Subcommand)]
pub enum CacheCommand {
    /// Delete every key of the given cache namespaces (default: all six).
    Flush {
        /// Comma-separated namespaces, e.g. `perm,filemeta,search,usage,folders,tags`.
        #[arg(long, value_enum, value_delimiter = ',')]
        namespaces: Vec<CacheNamespace>,
    },
}

/// Run one `cache` subcommand.
pub async fn run(command: CacheCommand, redis: &RedisHandle) -> anyhow::Result<()> {
    match command {
        CacheCommand::Flush { namespaces } => {
            let namespaces = if namespaces.is_empty() {
                CacheNamespace::value_variants().to_vec()
            } else {
                namespaces
            };
            for ns in namespaces {
                let prefix = ns.namespace().as_str();
                let deleted = flush_prefix(redis, prefix).await?;
                println!("{prefix}: {deleted} keys deleted");
            }
        }
    }
    Ok(())
}

/// Delete every key under `<prefix>:` with `SCAN` + `UNLINK`, never `KEYS` or `FLUSHDB`, so a
/// large keyspace does not block Redis.
async fn flush_prefix(redis: &RedisHandle, prefix: &str) -> anyhow::Result<usize> {
    let mut conn = redis.conn();
    let pattern = format!("{prefix}:*");
    let mut cursor: u64 = 0;
    let mut deleted = 0;
    loop {
        let (next, keys): (u64, Vec<String>) = ::redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(&pattern)
            .arg("COUNT")
            .arg(SCAN_COUNT)
            .query_async(&mut conn)
            .await?;
        if !keys.is_empty() {
            let removed: usize = ::redis::cmd("UNLINK").arg(&keys).query_async(&mut conn).await?;
            deleted += removed;
        }
        if next == 0 {
            return Ok(deleted);
        }
        cursor = next;
    }
}

#[cfg(test)]
mod tests {
    use anticloud_core::ids::new_cuid;
    use secrecy::SecretString;

    use super::*;

    #[test]
    fn only_rebuildable_caches_are_flushable() {
        let names: Vec<&str> = CacheNamespace::value_variants()
            .iter()
            .map(|ns| ns.namespace().as_str())
            .collect();
        assert_eq!(names, ["perm", "filemeta", "search", "usage", "folders", "tags"]);
    }

    #[tokio::test]
    async fn flush_deletes_only_the_prefix() {
        let url = std::env::var("TEST_REDIS_URL")
            .expect("TEST_REDIS_URL must be set (backend/docker-compose.dev.yml)");
        let redis = RedisHandle::connect(&SecretString::from(url)).unwrap();
        let mut conn = redis.conn();
        let prefix = format!("test:{}:perm", new_cuid());
        let sibling = format!("test:{}:session:keep", new_cuid());
        for i in 0..1_200 {
            let _: () = ::redis::cmd("SET")
                .arg(format!("{prefix}:{i}"))
                .arg(1)
                .query_async(&mut conn)
                .await
                .unwrap();
        }
        let _: () = ::redis::cmd("SET")
            .arg(&sibling)
            .arg(1)
            .query_async(&mut conn)
            .await
            .unwrap();

        assert_eq!(flush_prefix(&redis, &prefix).await.unwrap(), 1_200);
        assert_eq!(flush_prefix(&redis, &prefix).await.unwrap(), 0);
        let kept: bool = ::redis::cmd("EXISTS")
            .arg(&sibling)
            .query_async(&mut conn)
            .await
            .unwrap();
        assert!(kept);
        let _: usize = ::redis::cmd("DEL")
            .arg(&sibling)
            .query_async(&mut conn)
            .await
            .unwrap();
    }
}
