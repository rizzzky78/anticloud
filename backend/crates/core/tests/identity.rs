//! R2.1 / R2.3 integration tests against the dev Redis (`TEST_REDIS_URL`): session lookup
//! from Better-Auth's secondary storage and the sliding-window rate limiter. Every key carries
//! a random test id and is removed at the end.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use ::redis::AsyncCommands as _;
use anticloud_core::crypto::{SECURE_SESSION_COOKIE, SESSION_COOKIE, sign_session_cookie};
use anticloud_core::model::Role;
use anticloud_core::rate_limit::{RateLimit, check_rate_limit, is_throttled, record_failure};
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::current_user;
use secrecy::SecretString;
use serde::Deserialize;

fn redis() -> RedisHandle {
    let url = std::env::var("TEST_REDIS_URL")
        .unwrap_or_else(|_| panic!("TEST_REDIS_URL must be set; run tests in the cargo toolbox"));
    RedisHandle::connect(&url.into()).unwrap()
}

fn test_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    secret: String,
    cookie_value: String,
    token: String,
    record: String,
}

fn fixture() -> Fixture {
    serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap()
}

/// The fixture record with its expiry moved `offset_secs` from now and `edit` applied.
fn record(offset_secs: i64, edit: impl FnOnce(&mut serde_json::Value)) -> String {
    let mut value: serde_json::Value = serde_json::from_str(&fixture().record).unwrap();
    let expires = chrono::Utc::now() + chrono::Duration::seconds(offset_secs);
    value["session"]["expiresAt"] = expires
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    edit(&mut value);
    value.to_string()
}

async fn store(redis: &RedisHandle, token: &str, value: &str) {
    let () = redis
        .conn()
        .set_ex(format!("session:{token}"), value, 60)
        .await
        .unwrap();
}

async fn remove(redis: &RedisHandle, keys: &[String]) {
    let _: i64 = redis.conn().del(keys).await.unwrap();
}

#[tokio::test]
async fn sessions_resolve_like_get_current_user() {
    let redis = redis();
    let fx = fixture();
    let secret = SecretString::from(fx.secret.clone());
    let id = test_id();
    let (live, expired, disabled, missing) = (
        format!("live{id}"),
        format!("expired{id}"),
        format!("disabled{id}"),
        format!("missing{id}"),
    );
    store(&redis, &live, &record(3600, |_| {})).await;
    store(&redis, &expired, &record(-1, |_| {})).await;
    store(
        &redis,
        &disabled,
        &record(3600, |v| {
            v["user"]["disabledAt"] = "2026-12-18T01:00:00.000Z".into();
        }),
    )
    .await;

    let cookie = |name: &str, token: &str| format!("{name}={}", sign_session_cookie(token, &secret));

    for name in [SESSION_COOKIE, SECURE_SESSION_COOKIE] {
        let user = current_user(&redis, &secret, &cookie(name, &live))
            .await
            .unwrap()
            .expect("valid session");
        assert_eq!(user.role, Role::Viewer);
        assert_eq!(user.username.as_deref(), Some("jane"));
        assert_eq!(user.session_id, "w5WCqXZ4xRqQhsNLSAOlRMvq6d5Go4VB");
    }
    let decoded = percent_encoding::percent_decode_str(&sign_session_cookie(&live, &secret))
        .decode_utf8()
        .unwrap()
        .into_owned();
    let user = current_user(&redis, &secret, &format!("{SESSION_COOKIE}={decoded}"))
        .await
        .unwrap();
    assert!(user.is_some(), "an already-decoded cookie still verifies");

    for token in [&expired, &disabled, &missing] {
        let user = current_user(&redis, &secret, &cookie(SESSION_COOKIE, token))
            .await
            .unwrap();
        assert!(user.is_none(), "{token}");
    }
    let forged = format!("{SESSION_COOKIE}={live}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA%3D");
    assert!(current_user(&redis, &secret, &forged).await.unwrap().is_none());
    let other_secret = SecretString::from("another-secret-another-secret-another".to_owned());
    assert!(
        current_user(&redis, &other_secret, &cookie(SESSION_COOKIE, &live))
            .await
            .unwrap()
            .is_none()
    );

    remove(
        &redis,
        &[
            format!("session:{live}"),
            format!("session:{expired}"),
            format!("session:{disabled}"),
        ],
    )
    .await;
}

#[tokio::test]
async fn the_captured_better_auth_cookie_resolves() {
    let redis = redis();
    let fx = fixture();
    let secret = SecretString::from(fx.secret.clone());
    store(&redis, &fx.token, &record(3600, |_| {})).await;
    let header = format!("theme=dark; {SESSION_COOKIE}={}", fx.cookie_value);
    let user = current_user(&redis, &secret, &header).await.unwrap().unwrap();
    assert_eq!(user.email, "jane.doe@example.com");
    remove(&redis, &[format!("session:{}", fx.token)]).await;
}

#[tokio::test]
async fn rate_limit_counts_a_sliding_window_like_typescript() {
    let redis = redis();
    let key = format!("test-{}", test_id());
    let limit = RateLimit {
        max: 3,
        window_seconds: 60,
    };
    let mut seen = Vec::new();
    for _ in 0..4 {
        seen.push(check_rate_limit(&redis, &key, limit).await.unwrap());
    }
    assert!(seen[..3].iter().all(|r| r.allowed));
    assert_eq!(seen[2].remaining, 0);
    assert!(!seen[3].allowed);
    assert_eq!(seen[3].reset_in, 60);

    let r_key = format!("ratelimit:{key}");
    let mut conn = redis.conn();
    let members: Vec<(String, f64)> = conn.zrange_withscores(&r_key, 0, -1).await.unwrap();
    assert_eq!(members.len(), 4);
    for (member, score) in &members {
        let (ms, id) = member.split_once(':').unwrap();
        assert_eq!(ms.parse::<f64>().unwrap(), *score);
        uuid::Uuid::parse_str(id).unwrap();
    }
    let ttl: i64 = conn.pttl(&r_key).await.unwrap();
    assert!(ttl > 60_000 && ttl <= 120_000, "{ttl}");

    let old = chrono::Utc::now().timestamp_millis() - 61_000;
    let _: i64 = conn.zadd(&r_key, format!("{old}:stale"), old).await.unwrap();
    let _ = check_rate_limit(&redis, &key, limit).await.unwrap();
    let stale: Option<f64> = conn.zscore(&r_key, format!("{old}:stale")).await.unwrap();
    assert!(stale.is_none(), "members outside the window are pruned");
    remove(&redis, &[r_key]).await;
}

#[tokio::test]
async fn failure_throttle_peeks_without_counting() {
    let redis = redis();
    let key = format!("test-{}", test_id());
    let limit = RateLimit {
        max: 2,
        window_seconds: 60,
    };
    assert!(!is_throttled(&redis, &key, limit).await.unwrap());
    assert!(!is_throttled(&redis, &key, limit).await.unwrap());
    record_failure(&redis, &key, 60).await.unwrap();
    assert!(!is_throttled(&redis, &key, limit).await.unwrap());
    record_failure(&redis, &key, 60).await.unwrap();
    assert!(is_throttled(&redis, &key, limit).await.unwrap());
    remove(&redis, &[format!("ratelimit:{key}")]).await;
}
