//! R2.1 extractor and R2.3 edge-middleware acceptance tests, driven through
//! `tower::ServiceExt::oneshot` against the dev Redis (`TEST_REDIS_URL`). Keys carry a random
//! test id and are removed at the end.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use ::redis::AsyncCommands as _;
use anticloud_api::AppState;
use anticloud_api::extract::{Admin, ClientIp, CurrentUser, MaybeUser, RequireRole};
use anticloud_api::middleware::edge;
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::crypto::{SESSION_COOKIE, sign_session_cookie};
use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::response::Response;
use axum::routing::get;
use http_body_util::BodyExt;
use tower::ServiceExt;

const SECRET: &str = "test-better-auth-secret-0123456789abcdef";
const INTERNAL: &str = "test-internal-secret-0123456789abcdef";
const ORIGIN: &str = "http://localhost:3070";

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run tests in the cargo toolbox"))
}

fn ctx_with_redis(redis_url: &str) -> Ctx {
    let map: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", redis_url.to_owned()),
        ("MINIO_ENDPOINT", "localhost".to_owned()),
        ("MINIO_PORT", "9000".to_owned()),
        ("MINIO_ACCESS_KEY", "unused".to_owned()),
        ("MINIO_SECRET_KEY", "unused".to_owned()),
        ("MINIO_BUCKET", "unused".to_owned()),
        ("BETTER_AUTH_SECRET", SECRET.to_owned()),
        ("BETTER_AUTH_URL", ORIGIN.to_owned()),
        ("APP_URL", ORIGIN.to_owned()),
        ("CRON_SECRET", "test-cron-secret-0123".to_owned()),
        ("INTERNAL_API_SECRET", INTERNAL.to_owned()),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    Ctx::connect(Config::from_map(&map).unwrap(), API_DEFAULT_MAX_CONNECTIONS).unwrap()
}

/// Routes exercising every extractor, plus a catch-all, behind the edge layers.
fn app(ctx: &Ctx) -> Router {
    let routes = Router::new()
        .route("/api/me", get(|CurrentUser(user)| async move { user.id }))
        .route(
            "/api/maybe",
            get(|MaybeUser(user)| async move { user.map_or_else(|| "guest".to_owned(), |u| u.id) }),
        )
        .route(
            "/api/admin",
            get(|gate: RequireRole<Admin>| async move { gate.into_user().id }),
        )
        .route("/api/s/{token}", get(|ClientIp(ip)| async move { ip }))
        .fallback(|| async { "ok" })
        .with_state(AppState(ctx.clone()));
    edge(routes, ctx)
}

async fn send(app: &Router, request: Request<Body>) -> (Response, String) {
    let response = app.clone().oneshot(request).await.unwrap();
    let (parts, body) = response.into_parts();
    let bytes = body.collect().await.unwrap().to_bytes();
    (
        Response::from_parts(parts, Body::empty()),
        String::from_utf8(bytes.to_vec()).unwrap(),
    )
}

fn test_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// The captured Better-Auth record with a future expiry and `role`.
fn session_record(role: &str) -> String {
    #[derive(serde::Deserialize)]
    struct Fixture {
        record: String,
    }
    let fixture: Fixture = serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&fixture.record).unwrap();
    let expires = chrono::Utc::now() + chrono::Duration::hours(1);
    value["session"]["expiresAt"] = expires
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    value["user"]["role"] = role.into();
    value.to_string()
}

#[tokio::test]
async fn extractors_resolve_sessions_and_gate_roles() {
    let ctx = ctx_with_redis(&env("TEST_REDIS_URL"));
    let app = app(&ctx);
    let secret = ctx.config.better_auth_secret.clone();
    let (viewer, admin) = (format!("viewer{}", test_id()), format!("admin{}", test_id()));
    let mut conn = ctx.redis.conn();
    let () = conn
        .set_ex(format!("session:{viewer}"), session_record("VIEWER"), 60)
        .await
        .unwrap();
    let () = conn
        .set_ex(format!("session:{admin}"), session_record("ADMIN"), 60)
        .await
        .unwrap();
    let get_as = |path: &str, token: Option<&str>| {
        let mut builder = Request::get(path).header("sec-fetch-site", "same-origin");
        if let Some(token) = token {
            builder = builder.header(
                "cookie",
                format!("a=1; {SESSION_COOKIE}={}", sign_session_cookie(token, &secret)),
            );
        }
        builder.body(Body::empty()).unwrap()
    };

    let (response, body) = send(&app, get_as("/api/me", None)).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({ "code": "UNAUTHORIZED", "message": "Authentication required" })
    );
    assert_eq!(response.headers()["cache-control"], "no-store");

    let (response, body) = send(&app, get_as("/api/me", Some(&viewer))).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body, "StL5bxPjWoQrGOjUUG12efovZWHJ4AO6");

    let (_, body) = send(&app, get_as("/api/maybe", None)).await;
    assert_eq!(body, "guest");
    let (_, body) = send(&app, get_as("/api/maybe", Some(&format!("missing{}", test_id())))).await;
    assert_eq!(body, "guest");

    let (response, _) = send(&app, get_as("/api/admin", Some(&viewer))).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let (response, _) = send(&app, get_as("/api/admin", Some(&admin))).await;
    assert_eq!(response.status(), StatusCode::OK);
    let (response, _) = send(&app, get_as("/api/admin", None)).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let _: i64 = conn
        .del(&[format!("session:{viewer}"), format!("session:{admin}")])
        .await
        .unwrap();
}

#[tokio::test]
async fn csrf_blocks_cross_origin_writes_unless_internal() {
    let ctx = ctx_with_redis(&env("TEST_REDIS_URL"));
    let app = app(&ctx);
    let post = |origin: Option<&str>, internal: Option<&str>| {
        let mut builder = Request::post("/api/anything");
        if let Some(origin) = origin {
            builder = builder.header("origin", origin);
        }
        if let Some(secret) = internal {
            builder = builder.header("x-internal-secret", secret);
        }
        builder.body(Body::empty()).unwrap()
    };

    let (response, body) = send(&app, post(Some("http://evil.test"), None)).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({ "code": "FORBIDDEN", "message": "Cross-origin request blocked" })
    );
    let (response, _) = send(&app, post(None, None)).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let (response, _) = send(&app, post(Some("http://evil.test"), Some("wrong-secret"))).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);

    let (response, body) = send(&app, post(Some("http://evil.test"), Some(INTERNAL))).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body, "ok");
    let (response, _) = send(&app, post(Some(ORIGIN), None)).await;
    assert_eq!(response.status(), StatusCode::OK);
    let (response, _) = send(&app, Request::get("/api/anything").body(Body::empty()).unwrap()).await;
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn app_only_content_redirects_tabs_and_refuses_foreign_requests() {
    let ctx = ctx_with_redis(&env("TEST_REDIS_URL"));
    let app = app(&ctx);

    let tab = Request::get("/api/files/x")
        .header("sec-fetch-site", "none")
        .header("accept", "text/html")
        .body(Body::empty())
        .unwrap();
    let (response, _) = send(&app, tab).await;
    assert_eq!(response.status(), StatusCode::SEE_OTHER);
    assert_eq!(response.headers()["location"], "/view/x");

    let embed = Request::get("/api/files/x/thumbnail")
        .header("sec-fetch-site", "cross-site")
        .body(Body::empty())
        .unwrap();
    let (response, body) = send(&app, embed).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(response.headers()["cache-control"], "no-store");
    assert!(body.contains("Files can only be opened from inside Anticloud"));

    let own_page = Request::get("/api/files/x")
        .header("referer", format!("{ORIGIN}/files/x"))
        .body(Body::empty())
        .unwrap();
    let (response, _) = send(&app, own_page).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cross-origin-resource-policy"], "same-origin");

    let public = Request::get("/api/files/p/x").body(Body::empty()).unwrap();
    let (response, _) = send(&app, public).await;
    assert_eq!(response.status(), StatusCode::OK);
}

#[tokio::test]
async fn token_routes_are_throttled_per_client_address() {
    let ctx = ctx_with_redis(&env("TEST_REDIS_URL"));
    let app = app(&ctx);
    let ip = format!("test-{}", test_id());
    let hit = || {
        Request::get("/api/s/some-token")
            .header("x-client-ip", ip.as_str())
            .body(Body::empty())
            .unwrap()
    };
    for _ in 0..120 {
        let (response, body) = send(&app, hit()).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(body, ip);
    }
    let (response, body) = send(&app, hit()).await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.headers()["retry-after"], "60");
    assert!(body.contains("RATE_LIMITED"));

    let _: i64 = ctx
        .redis
        .conn()
        .del(format!("ratelimit:token-route:{ip}"))
        .await
        .unwrap();
}

#[tokio::test]
async fn token_routes_fail_open_when_redis_is_down() {
    let ctx = ctx_with_redis("redis://127.0.0.1:1");
    let app = app(&ctx);
    let (response, body) = send(
        &app,
        Request::get("/api/s/some-token").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body, "unknown");
}

#[tokio::test]
async fn every_response_carries_the_security_headers() {
    let ctx = ctx_with_redis(&env("TEST_REDIS_URL"));
    let app = app(&ctx);
    let (response, _) = send(&app, Request::get("/api/anything").body(Body::empty()).unwrap()).await;
    let headers = response.headers();
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["referrer-policy"], "strict-origin-when-cross-origin");
    assert_eq!(headers["x-frame-options"], "SAMEORIGIN");
    assert_eq!(
        headers["strict-transport-security"],
        "max-age=63072000; includeSubDomains"
    );
    assert!(
        headers["permissions-policy"]
            .to_str()
            .unwrap()
            .starts_with("camera=()")
    );
    assert!(headers.get("cross-origin-opener-policy").is_none());

    let https = Request::get("/api/anything")
        .header("x-forwarded-proto", "https")
        .body(Body::empty())
        .unwrap();
    let (response, _) = send(&app, https).await;
    assert_eq!(response.headers()["cross-origin-opener-policy"], "same-origin");
}
