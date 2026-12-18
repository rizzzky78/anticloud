//! R7.1 / R7.3 routes through the full `anticloud_api::app()` stack (edge layers included):
//! session cookies, status mapping, validation messages and the wire shapes of the sharing
//! endpoints. Fresh `#[sqlx::test]` database, dev Redis; session and `perm:` keys carry fresh
//! ids and are removed at the end.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;

use ::redis::AsyncCommands as _;
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::crypto::{SESSION_COOKIE, sign_session_cookie};
use anticloud_core::ctx::Ctx;
use anticloud_core::ids::{new_cuid, new_uuid};
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;

const SECRET: &str = "test-better-auth-secret-0123456789abcdef";
const ORIGIN: &str = "http://localhost:3070";

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set; run tests in the cargo toolbox"))
}

/// A `Ctx` on the dev Redis whose pool is the test database.
fn ctx(db: PgPool) -> Ctx {
    let map: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", "localhost".to_owned()),
        ("MINIO_PORT", "9000".to_owned()),
        ("MINIO_ACCESS_KEY", "unused".to_owned()),
        ("MINIO_SECRET_KEY", "unused".to_owned()),
        ("MINIO_BUCKET", "unused".to_owned()),
        ("BETTER_AUTH_SECRET", SECRET.to_owned()),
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

/// The fixture's Better-Auth record, re-pointed at `user_id` with `role` and a future expiry.
fn session_record(user_id: &str, role: &str) -> String {
    #[derive(serde::Deserialize)]
    struct Fixture {
        record: String,
    }
    let fixture: Fixture = serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap();
    let mut value: Value = serde_json::from_str(&fixture.record).unwrap();
    let expires = chrono::Utc::now() + chrono::Duration::hours(1);
    value["session"]["expiresAt"] = expires
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    value["session"]["userId"] = user_id.into();
    value["user"]["id"] = user_id.into();
    value["user"]["name"] = format!("User {user_id}").into();
    value["user"]["role"] = role.into();
    value.to_string()
}

/// A user row plus a live session; returns `(user id, session token)`.
async fn sign_in(ctx: &Ctx, role: &str) -> (String, String) {
    let id = new_cuid();
    sqlx::query(r#"INSERT INTO "user" (id, name, email, role) VALUES ($1, $2, $3, $4::"Role")"#)
        .bind(&id)
        .bind(format!("User {id}"))
        .bind(format!("{id}@example.test"))
        .bind(role)
        .execute(&ctx.db)
        .await
        .unwrap();
    let token = format!("tok{}", uuid::Uuid::new_v4().simple());
    let () = ctx
        .redis
        .conn()
        .set_ex(format!("session:{token}"), session_record(&id, role), 120)
        .await
        .unwrap();
    (id, token)
}

async fn file(db: &PgPool, owner: &str, folder_path: &str) -> String {
    let id = new_uuid();
    sqlx::query(
        r#"INSERT INTO file (id, "displayName", "folderPath", "objectKey", "mimeType", size, "ownerId")
        VALUES ($1, 'notes.txt', $2, $1, 'text/plain', 7, $3)"#,
    )
    .bind(&id)
    .bind(folder_path)
    .bind(owner)
    .execute(db)
    .await
    .unwrap();
    id
}

async fn call(
    app: &Router,
    method: Method,
    uri: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut builder = Request::builder()
        .method(method)
        .uri(uri)
        .header("origin", ORIGIN)
        .header("x-client-ip", "198.51.100.7");
    if let Some(token) = token {
        builder = builder.header(
            "cookie",
            format!(
                "{SESSION_COOKIE}={}",
                sign_session_cookie(token, &secrecy::SecretString::from(SECRET))
            ),
        );
    }
    let request = match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    };
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn cleanup(ctx: &Ctx, tokens: &[&str], ids: &[&str]) {
    let mut conn = ctx.redis.conn();
    for token in tokens {
        let _: i64 = conn.del(format!("session:{token}")).await.unwrap();
    }
    for id in ids {
        let keys: Vec<String> = ::redis::cmd("KEYS")
            .arg(format!("perm:*{id}*"))
            .query_async(&mut conn)
            .await
            .unwrap();
        if !keys.is_empty() {
            let _: i64 = conn.del(&keys).await.unwrap();
        }
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn file_grant_routes_round_trip(db: PgPool) {
    let ctx = ctx(db);
    let app = anticloud_api::app(ctx.clone());
    let (owner, owner_token) = sign_in(&ctx, "VIEWER").await;
    let (guest, guest_token) = sign_in(&ctx, "GUEST").await;
    let file = file(&ctx.db, &owner, "/").await;
    let permissions = format!("/api/v1/files/{file}/permissions");

    let (status, body) = call(&app, Method::GET, &permissions, None, None).await;
    assert_eq!(
        (status, body["code"].as_str()),
        (StatusCode::UNAUTHORIZED, Some("UNAUTHORIZED"))
    );

    let (status, body) = call(
        &app,
        Method::POST,
        &permissions,
        Some(&owner_token),
        Some(json!({ "targetUserId": guest, "role": "EDITOR", "expiresAt": "2001-01-01T00:00:00Z" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["message"], "Expiry must be in the future");

    let (status, body) = call(
        &app,
        Method::POST,
        &permissions,
        Some(&owner_token),
        Some(json!({ "targetUserId": guest, "role": "EDITOR", "expiresAt": "2999-06-01T12:00:00.000Z" })),
    )
    .await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "success": true })));

    let (status, body) = call(&app, Method::GET, &permissions, Some(&guest_token), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body[0]["userId"], guest.as_str());
    assert_eq!(body[0]["role"], "EDITOR");
    assert_eq!(body[0]["expiresAt"], "2999-06-01T12:00:00.000Z");
    assert_eq!(body[0]["user"]["role"], "GUEST");
    assert_eq!(body[0]["grantedBy"]["id"], owner.as_str());

    let (status, body) = call(
        &app,
        Method::GET,
        "/api/v1/shares/with-me",
        Some(&guest_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body[0]["fileId"], file.as_str());
    assert_eq!(body[0]["size"], "7");
    assert_eq!(body[0]["viaGroup"], Value::Null);

    let (status, body) = call(
        &app,
        Method::GET,
        "/api/v1/shares/by-me",
        Some(&owner_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (body[0]["people"].as_i64(), body[0]["activeLinks"].as_i64()),
        (Some(1), Some(0))
    );

    /* A GUEST holding an EDITOR grant resolves to VIEWER: managing grants stays out of reach. */
    let (status, _) = call(
        &app,
        Method::DELETE,
        &format!("{permissions}/{owner}"),
        Some(&guest_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = call(
        &app,
        Method::POST,
        &format!("/api/v1/files/{file}/leave"),
        Some(&guest_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = call(
        &app,
        Method::GET,
        "/api/v1/shares/with-me",
        Some(&guest_token),
        None,
    )
    .await;
    assert_eq!(body, json!([]));

    let ip: Option<String> = sqlx::query_scalar("SELECT ip FROM audit_log WHERE action = 'role.leave_file'")
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(ip.as_deref(), Some("198.51.100.7"));

    cleanup(&ctx, &[&owner_token, &guest_token], &[&owner, &guest, &file]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_share_routes_address_folders_by_path(db: PgPool) {
    let ctx = ctx(db);
    let app = anticloud_api::app(ctx.clone());
    let (owner, owner_token) = sign_in(&ctx, "VIEWER").await;
    let (friend, friend_token) = sign_in(&ctx, "VIEWER").await;
    let file = file(&ctx.db, &owner, "/a/b/c").await;

    let (status, body) = call(
        &app,
        Method::POST,
        "/api/v1/folders/shares",
        Some(&owner_token),
        Some(json!({ "path": "/a", "targetType": "user", "targetId": "", "role": "VIEWER" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        body["message"],
        "Too small: expected string to have >=1 characters"
    );

    let (status, body) = call(
        &app,
        Method::POST,
        "/api/v1/folders/shares",
        Some(&owner_token),
        Some(json!({ "path": "/", "targetType": "user", "targetId": friend, "role": "VIEWER" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["message"], "The root folder cannot be changed");

    let (status, _) = call(
        &app,
        Method::POST,
        "/api/v1/folders/shares",
        Some(&owner_token),
        Some(json!({ "path": "/a", "targetType": "user", "targetId": friend, "role": "VIEWER", "expiresAt": null })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = call(
        &app,
        Method::GET,
        "/api/v1/shares/folders-with-me",
        Some(&friend_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body[0]["path"], "/a");
    assert_eq!(body[0]["owner"], format!("User {owner}"));

    let (status, body) = call(
        &app,
        Method::GET,
        "/api/v1/folders/shares?path=%2Fa",
        Some(&owner_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body[0]["kind"], "user");
    assert_eq!(body[0]["targetId"], friend.as_str());
    let share_id = body[0]["id"].as_str().unwrap().to_owned();

    let (status, _) = call(
        &app,
        Method::DELETE,
        &format!("/api/v1/folders/shares/{share_id}"),
        Some(&friend_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(
        &app,
        Method::DELETE,
        &format!("/api/v1/folders/shares/{share_id}"),
        Some(&owner_token),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = call(
        &app,
        Method::GET,
        "/api/v1/shares/folders-with-me",
        Some(&friend_token),
        None,
    )
    .await;
    assert_eq!(body, json!([]));
    let (status, body) = call(
        &app,
        Method::DELETE,
        &format!("/api/v1/folders/shares/{share_id}"),
        Some(&owner_token),
        None,
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (StatusCode::NOT_FOUND, Some("Share not found"))
    );

    cleanup(&ctx, &[&owner_token, &friend_token], &[&owner, &friend, &file]).await;
}
