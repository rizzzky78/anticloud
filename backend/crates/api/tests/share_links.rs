//! R7.4 / R7.5 through the full `app()` (edge layers included): a signed-in owner creates,
//! lists, updates and revokes a link; a visitor sees the gate, opens it with the password and
//! receives the grant cookie; foreign origins and strangers are refused.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use ::redis::AsyncCommands as _;
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::crypto::{SESSION_COOKIE, sign_session_cookie};
use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;

const ORIGIN: &str = "http://localhost:3070";

/// One client address per test run, so throttle windows never mix with other runs.
fn client_ip() -> &'static str {
    static IP: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    IP.get_or_init(|| format!("test-{}", uuid::Uuid::new_v4().simple()))
}

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run tests in the cargo toolbox"))
}

fn ctx(db: PgPool) -> Ctx {
    let map: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", "localhost".to_owned()),
        ("MINIO_PORT", "9000".to_owned()),
        ("MINIO_ACCESS_KEY", "unused".to_owned()),
        ("MINIO_SECRET_KEY", "unused".to_owned()),
        ("MINIO_BUCKET", "unused".to_owned()),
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
    let ctx = Ctx::connect(Config::from_map(&map).unwrap(), API_DEFAULT_MAX_CONNECTIONS).unwrap();
    Ctx { db, ..ctx }
}

/// A user row plus a Better-Auth session record for it; returns (user id, cookie, redis key).
async fn signed_in(ctx: &Ctx, name: &str) -> (String, String, String) {
    let id = anticloud_core::ids::new_cuid();
    sqlx::query(r#"INSERT INTO "user" (id, name, email, "updatedAt") VALUES ($1, $2, $1 || '@x.io', now())"#)
        .bind(&id)
        .bind(name)
        .execute(&ctx.db)
        .await
        .unwrap();
    let token = format!("tok{}", uuid::Uuid::new_v4().simple());
    let expires = (chrono::Utc::now() + chrono::Duration::hours(1))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let record = json!({
        "session": { "id": format!("s-{id}"), "userId": id, "expiresAt": expires, "token": token },
        "user": { "id": id, "name": name, "email": format!("{id}@x.io"), "role": "VIEWER" },
    });
    let key = format!("session:{token}");
    let () = ctx
        .redis
        .conn()
        .set_ex(&key, record.to_string(), 120)
        .await
        .unwrap();
    let cookie = format!(
        "{SESSION_COOKIE}={}",
        sign_session_cookie(&token, &ctx.config.better_auth_secret)
    );
    (id, cookie, key)
}

async fn file(db: &PgPool, owner: &str) -> String {
    let id = anticloud_core::ids::new_uuid();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size, "updatedAt")
        VALUES ($1, $2, 'Q4 report.pdf', '/', $1, 'application/pdf', 5, now())"#,
    )
    .bind(&id)
    .bind(owner)
    .execute(db)
    .await
    .unwrap();
    id
}

async fn call(app: &Router, request: Request<Body>) -> (StatusCode, Option<String>, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let cookie = response
        .headers()
        .get("set-cookie")
        .map(|v| v.to_str().unwrap().to_owned());
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, cookie, body)
}

fn json_request(method: &str, uri: &str, cookie: &str, body: &Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("origin", ORIGIN)
        .header("x-client-ip", client_ip())
        .header("content-type", "application/json")
        .header("cookie", cookie)
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn get(uri: &str, cookie: &str) -> Request<Body> {
    Request::get(uri)
        .header("cookie", cookie)
        .header("x-client-ip", client_ip())
        .body(Body::empty())
        .unwrap()
}

#[sqlx::test(migrations = "../../migrations")]
async fn owners_manage_links_and_visitors_open_them(db: PgPool) {
    let ctx = ctx(db);
    let app = anticloud_api::app(ctx.clone());
    let (owner, owner_cookie, owner_key) = signed_in(&ctx, "Alex").await;
    let (_, stranger_cookie, stranger_key) = signed_in(&ctx, "Eve").await;
    let file_id = file(&ctx.db, &owner).await;

    let create = json!({ "kind": "FILE", "fileId": file_id, "password": "hunter22", "maxViews": 3 });
    let (status, _, item) = call(
        &app,
        json_request("POST", "/api/v1/share-links", &owner_cookie, &create),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{item}");
    assert_eq!(item["createdBy"], "Alex");
    assert_eq!(item["hasPassword"], true);
    let link_id = item["id"].as_str().unwrap().to_owned();
    let token = item["url"]
        .as_str()
        .unwrap()
        .rsplit('/')
        .next()
        .unwrap()
        .to_owned();

    let bad = json!({ "kind": "FILE", "fileId": file_id, "password": "abc", "maxViews": 0 });
    let (status, _, err) = call(
        &app,
        json_request("POST", "/api/v1/share-links", &owner_cookie, &bad),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        err["message"],
        "Password must be at least 4 characters; Too small: expected number to be >=1"
    );

    let (status, _, list) = call(
        &app,
        get(&format!("/api/v1/files/{file_id}/share-links"), &owner_cookie),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list.as_array().unwrap().len(), 1);
    let (status, _, _) = call(
        &app,
        get(&format!("/api/v1/files/{file_id}/share-links"), &stranger_cookie),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let cross_site = Request::post("/api/v1/share-links")
        .header("origin", "http://evil.test")
        .header("cookie", &owner_cookie)
        .header("content-type", "application/json")
        .body(Body::from(create.to_string()))
        .unwrap();
    assert_eq!(call(&app, cross_site).await.0, StatusCode::FORBIDDEN);

    let (_, _, landing) = call(&app, get(&format!("/api/v1/public/share/{token}"), "")).await;
    assert_eq!(landing["gate"]["needsPassword"], true);
    assert_eq!(landing["gate"]["title"], "Q4 report.pdf");
    assert_eq!(landing["gate"]["opensLeft"], 3);

    let open_uri = format!("/api/s/{token}/open");
    let (_, cookie, wrong) = call(
        &app,
        json_request("POST", &open_uri, "", &json!({ "password": "nope" })),
    )
    .await;
    assert_eq!(wrong, json!({ "ok": false, "message": "Incorrect password." }));
    assert!(cookie.is_none());
    let (_, cookie, right) = call(
        &app,
        json_request("POST", &open_uri, "", &json!({ "password": "hunter22" })),
    )
    .await;
    assert_eq!(right, json!({ "ok": true }));
    let grant = cookie.unwrap();
    assert!(grant.starts_with(&format!("ac_share_{link_id}=")), "{grant}");
    assert!(grant.contains("HttpOnly") && grant.contains("SameSite=Lax") && !grant.contains("Secure"));
    let grant_pair = grant.split(';').next().unwrap().to_owned();

    let (_, _, landing) = call(&app, get(&format!("/api/v1/public/share/{token}"), &grant_pair)).await;
    assert_eq!(landing["content"]["file"]["displayName"], "Q4 report.pdf");
    assert_eq!(landing["content"]["file"]["previewKind"], "pdf");

    let update = json!({ "label": "Board", "expiresAt": null });
    let uri = format!("/api/v1/share-links/{link_id}");
    let (status, _, updated) = call(&app, json_request("PATCH", &uri, &owner_cookie, &update)).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["label"], "Board");
    assert_eq!(updated["viewCount"], 1);

    let (status, _, revoked) = call(&app, json_request("DELETE", &uri, &owner_cookie, &json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(revoked, json!({ "linkId": link_id }));
    let (_, _, landing) = call(&app, get(&format!("/api/v1/public/share/{token}"), &grant_pair)).await;
    assert_eq!(landing["unavailable"], "revoked");
    let (status, _, _) = call(&app, get(&format!("/api/s/{token}"), &grant_pair)).await;
    assert_eq!(status, StatusCode::GONE);

    let (_, _, activity) = call(
        &app,
        get(&format!("/api/v1/share-links/{link_id}/activity"), &owner_cookie),
    )
    .await;
    assert_eq!(activity[0]["event"], "VIEW");
    assert_eq!(activity[0]["userAgent"], Value::Null);

    let _: i64 = ctx.redis.conn().del(&[owner_key, stranger_key]).await.unwrap();
}

#[sqlx::test(migrations = "../../migrations")]
async fn drop_uploads_are_routed_outside_the_deadline(db: PgPool) {
    let app = anticloud_api::app(ctx(db));
    let request = Request::post("/api/s/no-such-token/upload")
        .header("origin", ORIGIN)
        .header("x-client-ip", client_ip())
        .header("content-length", "5")
        .header("x-display-name", "a.txt")
        .body(Body::from("hello"))
        .unwrap();
    let (status, _, body) = call(&app, request).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        body,
        json!({ "code": "NOT_FOUND", "message": "This upload link is not available" })
    );
}
