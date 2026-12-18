//! JSON cache helpers on Redis (R0.4; port of `lib/cache.ts`).
//!
//! Keys are built with [`crate::redis::key`] so they respect the namespace convention. A
//! value that no longer parses (a shape change between releases) reads as a miss instead of
//! an error, exactly like the TS helpers, so a deploy never needs a cache flush to stay up.

use ::redis::AsyncCommands;
use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::{AppError, AppResult};
use crate::redis::RedisHandle;
use crate::telemetry::incr_metric;

/// Keys scanned per `SCAN` step in [`del_by_prefix`].
const SCAN_COUNT: usize = 100;

/// Read and parse a JSON value. `None` on a miss or on unparseable data. Counts
/// `metrics:cache_hits_total` / `metrics:cache_misses_total` without waiting for them.
pub async fn get_json<T: DeserializeOwned>(redis: &RedisHandle, key: &str) -> AppResult<Option<T>> {
    let raw: Option<String> = redis.conn().get(key).await.map_err(AppError::internal)?;
    incr_metric(
        redis,
        if raw.is_some() {
            "cache_hits_total"
        } else {
            "cache_misses_total"
        },
    );
    Ok(raw.and_then(|raw| match serde_json::from_str(&raw) {
        Ok(value) => Some(value),
        Err(err) => {
            tracing::debug!(key, error = %err, "cached value no longer parses, treating as a miss");
            None
        }
    }))
}

/// Serialise and store a JSON value. `ttl_seconds` of `None` or `Some(0)` stores it without
/// expiry.
pub async fn set_json<T: Serialize + ?Sized>(
    redis: &RedisHandle,
    key: &str,
    value: &T,
    ttl_seconds: Option<u64>,
) -> AppResult<()> {
    let raw = serde_json::to_string(value)?;
    let mut conn = redis.conn();
    match ttl_seconds {
        Some(ttl) if ttl > 0 => conn.set_ex::<_, _, ()>(key, raw, ttl).await,
        _ => conn.set::<_, _, ()>(key, raw).await,
    }
    .map_err(AppError::internal)
}

/// Delete exact keys. Returns how many existed.
pub async fn del(redis: &RedisHandle, keys: &[&str]) -> AppResult<u64> {
    if keys.is_empty() {
        return Ok(0);
    }
    redis.conn().del(keys).await.map_err(AppError::internal)
}

/// Delete every key starting with `prefix`, walking the keyspace with `SCAN` and removing
/// batches with `UNLINK` (never `KEYS`, which blocks the server). Returns how many were
/// removed. Glob metacharacters in `prefix` are escaped, so it is matched literally.
pub async fn del_by_prefix(redis: &RedisHandle, prefix: &str) -> AppResult<u64> {
    let pattern = format!("{}*", escape_glob(prefix));
    let mut conn = redis.conn();
    let mut cursor: u64 = 0;
    let mut removed: u64 = 0;
    loop {
        let (next, keys): (u64, Vec<String>) = ::redis::cmd("SCAN")
            .arg(cursor)
            .arg("MATCH")
            .arg(&pattern)
            .arg("COUNT")
            .arg(SCAN_COUNT)
            .query_async(&mut conn)
            .await
            .map_err(AppError::internal)?;
        if !keys.is_empty() {
            let n: u64 = conn.unlink(&keys).await.map_err(AppError::internal)?;
            removed += n;
        }
        if next == 0 {
            return Ok(removed);
        }
        cursor = next;
    }
}

/// Escape the `MATCH` glob metacharacters `* ? [ ] \`.
fn escape_glob(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for c in input.chars() {
        if matches!(c, '*' | '?' | '[' | ']' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::escape_glob;

    #[test]
    fn escapes_glob_metacharacters() {
        assert_eq!(escape_glob("search:u1:"), "search:u1:");
        assert_eq!(escape_glob(r"a*b?[c]\d"), r"a\*b\?\[c\]\\d");
    }
}
