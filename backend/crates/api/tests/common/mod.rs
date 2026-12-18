//! Shared harness of the byte-route tests: a full `app(ctx)` on a `#[sqlx::test]` database,
//! the dev Redis and a MinIO bucket of its own, plus signed-in users backed by forged
//! Better-Auth session records.
#![allow(dead_code, reason = "each test binary uses a subset")]

use std::collections::HashMap;

use ::redis::AsyncCommands as _;
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::crypto::{SESSION_COOKIE, sign_session_cookie};
use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, request::Builder};
use axum::response::Response;
use http_body_util::BodyExt;
use sqlx::PgPool;
use tower::ServiceExt;

pub const ORIGIN: &str = "http://localhost:3070";

pub fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run tests in the cargo toolbox"))
}

pub fn test_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// A `Ctx` on the test database, the dev Redis and a fresh bucket; `extra` overrides env.
pub async fn ctx(db: PgPool, extra: &[(&str, &str)]) -> Ctx {
    let mut map: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", env("TEST_MINIO_ENDPOINT")),
        ("MINIO_PORT", env("TEST_MINIO_PORT")),
        ("MINIO_ACCESS_KEY", env("TEST_MINIO_ACCESS_KEY")),
        ("MINIO_SECRET_KEY", env("TEST_MINIO_SECRET_KEY")),
        ("MINIO_BUCKET", format!("anticloud-test-{}", test_id())),
        (
            "BETTER_AUTH_SECRET",
            "test-better-auth-secret-0123456789abcdef".to_owned(),
        ),
        ("BETTER_AUTH_URL", ORIGIN.to_owned()),
        ("APP_URL", ORIGIN.to_owned()),
        ("CRON_SECRET", "test-cron-secret-0123".to_owned()),
        (
            "INTERNAL_API_SECRET",
            "test-internal-secret-0123456789abcdef".to_owned(),
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    for (k, v) in extra {
        map.insert((*k).to_owned(), (*v).to_owned());
    }
    let ctx = Ctx::connect(Config::from_map(&map).unwrap(), API_DEFAULT_MAX_CONNECTIONS).unwrap();
    let ctx = Ctx { db, ..ctx };
    ctx.storage.ensure_bucket().await.unwrap();
    ctx
}

/// Remove every object, then the bucket.
pub async fn drop_bucket(ctx: &Ctx) {
    let keys = object_keys(ctx).await;
    ctx.storage.remove_many(&keys).await.unwrap();
    ctx.storage
        .client()
        .delete_bucket()
        .bucket(ctx.storage.bucket())
        .send()
        .await
        .unwrap();
}

pub async fn object_keys(ctx: &Ctx) -> Vec<String> {
    let listed = ctx
        .storage
        .client()
        .list_objects_v2()
        .bucket(ctx.storage.bucket())
        .send()
        .await
        .unwrap();
    listed
        .contents()
        .iter()
        .filter_map(|o| o.key().map(str::to_owned))
        .collect()
}

/// The captured Better-Auth session record (`fixtures/session.json`).
#[derive(serde::Deserialize)]
struct SessionFixture {
    record: String,
}

/// A user row plus a live session; returns `(user id, Cookie header value)`.
pub async fn sign_in(ctx: &Ctx, role: &str, quota: Option<i64>) -> (String, String) {
    let id = format!("user{}", test_id());
    sqlx::query(
        r#"INSERT INTO "user" (id, name, email, role, "storageQuota") VALUES ($1, 'Test User', $2, $3::"Role", $4)"#,
    )
    .bind(&id)
    .bind(format!("{id}@example.com"))
    .bind(role)
    .bind(quota)
    .execute(&ctx.db)
    .await
    .unwrap();

    let fixture: SessionFixture =
        serde_json::from_str(include_str!("../../../../fixtures/session.json")).unwrap();
    let mut record: serde_json::Value = serde_json::from_str(&fixture.record).unwrap();
    let expires = chrono::Utc::now() + chrono::Duration::hours(1);
    record["session"]["expiresAt"] = expires
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    record["session"]["userId"] = id.clone().into();
    record["user"]["id"] = id.clone().into();
    record["user"]["role"] = role.into();
    record["user"]["name"] = "Test User".into();
    let token = format!("tok{}", test_id());
    let () = ctx
        .redis
        .conn()
        .set_ex(format!("session:{token}"), record.to_string(), 600)
        .await
        .unwrap();
    let cookie = format!(
        "{SESSION_COOKIE}={}",
        sign_session_cookie(&token, &ctx.config.better_auth_secret)
    );
    (id, cookie)
}

/// A request as the app's own pages send it (same-origin fetch, app `Origin`).
pub fn request(method: &str, uri: &str, cookie: Option<&str>) -> Builder {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("origin", ORIGIN)
        .header("sec-fetch-site", "same-origin");
    if let Some(cookie) = cookie {
        builder = builder.header("cookie", cookie);
    }
    builder
}

pub async fn send(app: &Router, request: Request<Body>) -> Response {
    app.clone().oneshot(request).await.unwrap()
}

pub async fn body_bytes(response: Response) -> Vec<u8> {
    response.into_body().collect().await.unwrap().to_bytes().to_vec()
}

pub async fn body_json(response: Response) -> serde_json::Value {
    serde_json::from_slice(&body_bytes(response).await).unwrap()
}
