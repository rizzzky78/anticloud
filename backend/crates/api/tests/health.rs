//! R0.5 acceptance: `/healthz` answers 200, `/readyz` answers 200 when Postgres, Redis and
//! storage are up and 503 naming the failed component when one is down. Runs against the dev
//! services (`DATABASE_URL`, `TEST_REDIS_URL`, `TEST_MINIO_*`).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::ctx::Ctx;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use tower::ServiceExt;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| {
        panic!("{name} must be set; run tests in the cargo toolbox (RUST_MIGRATION.md §8)")
    })
}

/// A `Ctx` on the dev services with its own bucket (created), or with `database_url`
/// overridden.
async fn ctx(bucket: &str, database_url: Option<&str>) -> Ctx {
    let map: HashMap<String, String> = [
        (
            "DATABASE_URL",
            database_url.map_or_else(|| env("DATABASE_URL"), str::to_owned),
        ),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", env("TEST_MINIO_ENDPOINT")),
        ("MINIO_PORT", env("TEST_MINIO_PORT")),
        ("MINIO_ACCESS_KEY", env("TEST_MINIO_ACCESS_KEY")),
        ("MINIO_SECRET_KEY", env("TEST_MINIO_SECRET_KEY")),
        ("MINIO_BUCKET", bucket.to_owned()),
        (
            "BETTER_AUTH_SECRET",
            "test-better-auth-secret-0123456789abcdef".to_owned(),
        ),
        ("BETTER_AUTH_URL", "http://localhost:3070".to_owned()),
        ("APP_URL", "http://localhost:3070".to_owned()),
        ("CRON_SECRET", "test-cron-secret-0123".to_owned()),
        (
            "INTERNAL_API_SECRET",
            "test-internal-secret-0123456789abcdef".to_owned(),
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    let ctx = Ctx::connect(Config::from_map(&map).unwrap(), API_DEFAULT_MAX_CONNECTIONS).unwrap();
    ctx.storage.ensure_bucket().await.unwrap();
    ctx
}

async fn get(ctx: Ctx, path: &str) -> (StatusCode, serde_json::Value, Option<String>) {
    let response = anticloud_api::app(ctx)
        .oneshot(Request::get(path).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let request_id = response
        .headers()
        .get("x-request-id")
        .map(|v| v.to_str().unwrap().to_owned());
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap(), request_id)
}

async fn drop_bucket(ctx: &Ctx) {
    ctx.storage
        .client()
        .delete_bucket()
        .bucket(ctx.storage.bucket())
        .send()
        .await
        .unwrap();
}

#[tokio::test]
async fn liveness_answers_ok_with_a_request_id() {
    let bucket = format!("anticloud-test-{}", uuid::Uuid::new_v4().simple());
    let ctx = ctx(&bucket, None).await;
    for path in ["/healthz", "/api/health"] {
        let (status, body, request_id) = get(ctx.clone(), path).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, serde_json::json!({ "status": "ok" }));
        assert!(
            request_id.is_some_and(|id| !id.is_empty()),
            "x-request-id must be set"
        );
    }
    drop_bucket(&ctx).await;
}

#[tokio::test]
async fn readiness_is_200_when_everything_is_up() {
    let bucket = format!("anticloud-test-{}", uuid::Uuid::new_v4().simple());
    let ctx = ctx(&bucket, None).await;
    let (status, body, _) = get(ctx.clone(), "/readyz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        serde_json::json!({ "postgres": "up", "redis": "up", "storage": "up" })
    );
    drop_bucket(&ctx).await;
}

#[tokio::test]
async fn readiness_is_503_when_postgres_is_down() {
    let bucket = format!("anticloud-test-{}", uuid::Uuid::new_v4().simple());
    // Nothing listens on port 1: the lazy pool fails its first connect.
    let ctx = ctx(&bucket, Some("postgres://nobody:nothing@127.0.0.1:1/none")).await;
    let (status, body, _) = get(ctx.clone(), "/readyz").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        body,
        serde_json::json!({ "postgres": "down", "redis": "up", "storage": "up" })
    );
    drop_bucket(&ctx).await;
}
