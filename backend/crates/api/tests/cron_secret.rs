//! `CronSecret`: only `Authorization: Bearer <CRON_SECRET>` passes; anything else is a
//! plain-text `401 Unauthorized` like the TS cron and metrics routes.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use anticloud_api::AppState;
use anticloud_api::extract::CronSecret;
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get;
use http_body_util::BodyExt;
use tower::ServiceExt;

const CRON: &str = "test-cron-secret-0123";

fn app() -> Router {
    let map: HashMap<String, String> = [
        ("DATABASE_URL", "postgres://unused:unused@127.0.0.1:1/unused"),
        ("REDIS_URL", "redis://127.0.0.1:1"),
        ("MINIO_ENDPOINT", "localhost"),
        ("MINIO_PORT", "9000"),
        ("MINIO_ACCESS_KEY", "unused"),
        ("MINIO_SECRET_KEY", "unused"),
        ("MINIO_BUCKET", "unused"),
        ("BETTER_AUTH_SECRET", "test-better-auth-secret-0123456789abcdef"),
        ("BETTER_AUTH_URL", "http://localhost:3070"),
        ("APP_URL", "http://localhost:3070"),
        ("CRON_SECRET", CRON),
        ("INTERNAL_API_SECRET", "test-internal-secret-0123456789abcdef"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v.to_owned()))
    .collect();
    let ctx = Ctx::connect(Config::from_map(&map).unwrap(), API_DEFAULT_MAX_CONNECTIONS).unwrap();
    Router::new()
        .route("/cron", get(|_: CronSecret| async { "ran" }))
        .with_state(AppState(ctx))
}

async fn call(authorization: Option<&str>) -> (StatusCode, String) {
    let mut request = Request::get("/cron");
    if let Some(value) = authorization {
        request = request.header("authorization", value);
    }
    let response = app().oneshot(request.body(Body::empty()).unwrap()).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(body.to_vec()).unwrap())
}

#[tokio::test]
async fn only_the_exact_bearer_passes() {
    assert_eq!(
        call(Some(&format!("Bearer {CRON}"))).await,
        (StatusCode::OK, "ran".to_owned())
    );
    for wrong in [
        None,
        Some(""),
        Some(CRON),
        Some("Bearer "),
        Some("bearer test-cron-secret-0123"),
        Some("Bearer test-cron-secret-0124"),
        Some("Bearer test-cron-secret-01234"),
    ] {
        assert_eq!(
            call(wrong).await,
            (StatusCode::UNAUTHORIZED, "Unauthorized".to_owned()),
            "{wrong:?}"
        );
    }
}
