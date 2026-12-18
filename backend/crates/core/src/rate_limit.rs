//! Sliding-window rate limiter compatible with `lib/rate-limit.ts` (R2.3).
//!
//! Each counted request adds the member `"<ms>:<uuid>"` scored by its millisecond timestamp
//! to the sorted set `ratelimit:<key>`; members older than the window are pruned in the same
//! `MULTI` before counting. Keys, members and limits are byte-identical to the TS ones, so
//! both stacks share windows during the migration, together with Better-Auth's own
//! `signin:*` / `2fa:*` throttles in the same namespace.

use ::redis::AsyncCommands as _;

use crate::error::{AppError, AppResult};
use crate::redis::{Namespace, RedisHandle, key};

/// A request budget: at most `max` requests per `window_seconds`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimit {
    /// Requests allowed in the window.
    pub max: u64,
    /// Window length in seconds.
    pub window_seconds: u64,
}

/// Uploads per user (`UPLOAD_RATE_LIMIT`), counted apart from replaces.
pub const UPLOAD_RATE_LIMIT: RateLimit = RateLimit {
    max: 300,
    window_seconds: 60,
};
/// Replaces per user (`REPLACE_RATE_LIMIT`).
pub const REPLACE_RATE_LIMIT: RateLimit = RateLimit {
    max: 20,
    window_seconds: 60,
};
/// Anonymous bearer-token routes per client address (`TOKEN_ROUTE_RATE_LIMIT`).
pub const TOKEN_ROUTE_RATE_LIMIT: RateLimit = RateLimit {
    max: 120,
    window_seconds: 60,
};

/// `token-route:<ip>` (`tokenRouteRateKey`).
#[must_use]
pub fn token_route_key(ip: &str) -> String {
    format!("token-route:{ip}")
}

/// `upload:<userId>` (`uploadRateKey`).
#[must_use]
pub fn upload_key(user_id: &str) -> String {
    format!("upload:{user_id}")
}

/// `replace:<userId>` (`replaceRateKey`).
#[must_use]
pub fn replace_key(user_id: &str) -> String {
    format!("replace:{user_id}")
}

/// Outcome of [`check_rate_limit`] (`RateLimitResult`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitResult {
    /// Whether this request is within the budget.
    pub allowed: bool,
    /// Requests left in the current window.
    pub remaining: u64,
    /// Seconds to suggest in `Retry-After` (the window length, as in TS).
    pub reset_in: u64,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn window_ms(window_seconds: u64) -> i64 {
    i64::try_from(window_seconds.saturating_mul(1000)).unwrap_or(i64::MAX)
}

fn member(now: i64) -> String {
    format!("{now}:{}", uuid::Uuid::new_v4())
}

/// Count one request against `key` and report whether it is allowed (`checkRateLimit`).
///
/// The request is counted even when refused, exactly like the TS limiter, so hammering a
/// limited key keeps it limited.
pub async fn check_rate_limit(
    redis: &RedisHandle,
    key_name: &str,
    limit: RateLimit,
) -> AppResult<RateLimitResult> {
    let r_key = key(Namespace::Ratelimit, &[&key_name]);
    let now = now_ms();
    let window = window_ms(limit.window_seconds);
    let (count,): (u64,) = ::redis::pipe()
        .atomic()
        .zrembyscore(&r_key, "-inf", now - window)
        .ignore()
        .zadd(&r_key, member(now), now)
        .ignore()
        .zcard(&r_key)
        .pexpire(&r_key, window.saturating_mul(2))
        .ignore()
        .query_async(&mut redis.conn())
        .await
        .map_err(AppError::internal)?;
    Ok(RateLimitResult {
        allowed: count <= limit.max,
        remaining: limit.max.saturating_sub(count),
        reset_in: limit.window_seconds,
    })
}

/// Whether `key` already holds `max` failures in the window, without counting
/// (`isThrottled`). Failure-only throttles are keyed by the target (account, file, link).
pub async fn is_throttled(redis: &RedisHandle, key_name: &str, limit: RateLimit) -> AppResult<bool> {
    let r_key = key(Namespace::Ratelimit, &[&key_name]);
    let mut conn = redis.conn();
    let _: u64 = conn
        .zrembyscore(&r_key, "-inf", now_ms() - window_ms(limit.window_seconds))
        .await
        .map_err(AppError::internal)?;
    let count: u64 = conn.zcard(&r_key).await.map_err(AppError::internal)?;
    Ok(count >= limit.max)
}

/// Count one failed attempt against `key` (`recordFailure`).
pub async fn record_failure(redis: &RedisHandle, key_name: &str, window_seconds: u64) -> AppResult<()> {
    let r_key = key(Namespace::Ratelimit, &[&key_name]);
    let now = now_ms();
    let () = ::redis::pipe()
        .atomic()
        .zadd(&r_key, member(now), now)
        .ignore()
        .pexpire(&r_key, window_ms(window_seconds))
        .ignore()
        .query_async(&mut redis.conn())
        .await
        .map_err(AppError::internal)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_and_limits_match_typescript() {
        assert_eq!(token_route_key("203.0.113.7"), "token-route:203.0.113.7");
        assert_eq!(upload_key("u1"), "upload:u1");
        assert_eq!(replace_key("u1"), "replace:u1");
        assert_eq!(
            (UPLOAD_RATE_LIMIT.max, UPLOAD_RATE_LIMIT.window_seconds),
            (300, 60)
        );
        assert_eq!(
            (REPLACE_RATE_LIMIT.max, REPLACE_RATE_LIMIT.window_seconds),
            (20, 60)
        );
        assert_eq!(
            (TOKEN_ROUTE_RATE_LIMIT.max, TOKEN_ROUTE_RATE_LIMIT.window_seconds),
            (120, 60)
        );
        let m = member(1_700_000_000_123);
        let (ms, id) = m.split_once(':').unwrap();
        assert_eq!(ms, "1700000000123");
        assert_eq!(uuid::Uuid::parse_str(id).unwrap().get_version_num(), 4);
    }
}
