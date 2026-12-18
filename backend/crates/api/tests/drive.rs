//! Google Drive endpoints (R11.4): `404` everywhere while the integration is disabled, and the
//! link / sharing / unlink / disconnect flow against a mock Google.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use std::sync::{Arc, Mutex};

use ::redis::AsyncCommands as _;
use anticloud_api::app;
use anticloud_core::crypto::better_auth;
use anticloud_core::ctx::Ctx;
use anticloud_core::drive::google::DRIVE_SCOPE;
use anticloud_core::jobs::{JobQueue, Lane};
use axum::body::Body;
use axum::http::{Method, StatusCode, Uri};
use common::{ctx, drop_bucket, request, send, sign_in};
use serde_json::{Value, json};
use sqlx::PgPool;

/// The 8 Drive routes, with a valid body where they take one.
fn routes(file_id: &str) -> Vec<(&'static str, String, Option<Value>)> {
    vec![
        ("GET", "/api/v1/drive/status".into(), None),
        ("POST", "/api/v1/drive/retry-failed".into(), None),
        (
            "POST",
            "/api/v1/drive/disconnect".into(),
            Some(json!({ "removeCopies": false })),
        ),
        ("GET", format!("/api/v1/files/{file_id}/drive"), None),
        (
            "POST",
            format!("/api/v1/files/{file_id}/drive/link"),
            Some(json!({ "sharing": "PRIVATE" })),
        ),
        (
            "PUT",
            format!("/api/v1/files/{file_id}/drive/sharing"),
            Some(json!({ "sharing": "PUBLIC" })),
        ),
        ("POST", format!("/api/v1/files/{file_id}/drive/retry"), None),
        (
            "DELETE",
            format!("/api/v1/files/{file_id}/drive/link?removeCopy=true"),
            None,
        ),
    ]
}

async fn call(
    app: &axum::Router,
    method: &str,
    uri: &str,
    cookie: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let builder = request(method, uri, Some(cookie));
    let req = match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string())),
        None => builder.body(Body::empty()),
    }
    .unwrap();
    let response = send(app, req).await;
    let status = response.status();
    let bytes = common::body_bytes(response).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn insert_file(ctx: &Ctx, owner: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size, "updatedAt")
        VALUES ($1, $2, 'a.txt', '/', $1, 'text/plain', 1, now())"#,
    )
    .bind(&id)
    .bind(owner)
    .execute(&ctx.db)
    .await
    .unwrap();
    id
}

/// Mock Google that records every call and answers success.
async fn mock_google() -> (Arc<Mutex<Vec<String>>>, String) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let app = axum::Router::new().fallback(move |method: Method, uri: Uri| {
        let seen = seen.clone();
        async move {
            seen.lock().unwrap().push(format!("{method} {}", uri.path()));
            StatusCode::NO_CONTENT
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (calls, base)
}

/// Drive jobs of this test, taken back off the shared Redis lanes.
async fn drain_jobs(ctx: &Ctx) -> Vec<Value> {
    let jobs = sqlx::query!(r#"SELECT id, payload FROM job WHERE type = 'DRIVE_SYNC' ORDER BY "createdAt""#)
        .fetch_all(&ctx.db)
        .await
        .unwrap();
    let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
    for job in &jobs {
        for lane in Lane::ALL {
            let _: usize = ctx
                .redis
                .conn()
                .lrem(&queue.keys(lane).queue, 0, &job.id)
                .await
                .unwrap();
        }
    }
    jobs.into_iter().map(|j| j.payload).collect()
}

#[sqlx::test(migrations = "../../migrations")]
async fn every_endpoint_is_404_while_drive_is_disabled(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let (user, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let file = insert_file(&ctx, &user).await;
    let app = app(ctx.clone());
    for (method, uri, body) in routes(&file) {
        let (status, _) = call(&app, method, &uri, &cookie, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}");
    }
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn link_share_unlink_and_disconnect(db: PgPool) {
    let (calls, base) = mock_google().await;
    let google = [
        ("GOOGLE_CLIENT_ID", "cid"),
        ("GOOGLE_CLIENT_SECRET", "csecret"),
        ("GOOGLE_OAUTH_URL", base.as_str()),
        ("GOOGLE_API_URL", base.as_str()),
    ];
    let ctx = ctx(db, &google).await;
    let app = app(ctx.clone());
    let (user, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (_, stranger) = sign_in(&ctx, "VIEWER", None).await;
    let file = insert_file(&ctx, &user).await;

    // Not connected yet.
    let (status, body) = call(&app, "GET", "/api/v1/drive/status", &cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({ "enabled": true, "connected": false, "scopeMissing": false, "linkedFiles": 0, "failedFiles": 0 })
    );
    let link_uri = format!("/api/v1/files/{file}/drive/link");
    let private = Some(json!({ "sharing": "PRIVATE" }));
    let (status, body) = call(&app, "POST", &link_uri, &cookie, private.clone()).await;
    assert_eq!(
        (status, body["message"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("Connect Google Drive in Settings first")
        )
    );

    let secret = &ctx.config.better_auth_secret;
    sqlx::query(
        r#"INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", "accessTokenExpiresAt", scope, "updatedAt")
        VALUES ('acc-1', 'google-1', 'google', $1, $2, (now() AT TIME ZONE 'UTC') + interval '1 hour', $3, now())"#,
    )
    .bind(&user)
    .bind(better_auth::encrypt(secret, "live-token").unwrap())
    .bind(DRIVE_SCOPE)
    .execute(&ctx.db)
    .await
    .unwrap();

    // Only the owner links; a second link is a conflict.
    let (status, _) = call(&app, "POST", &link_uri, &stranger, private.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, body) = call(&app, "POST", &link_uri, &cookie, private.clone()).await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "fileId": file })));
    let (status, _) = call(&app, "POST", &link_uri, &cookie, private).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(drain_jobs(&ctx).await, [json!({ "op": "sync", "fileId": file })]);

    // Public sharing is refused for a password-protected file.
    let sharing_uri = format!("/api/v1/files/{file}/drive/sharing");
    sqlx::query(r#"UPDATE file SET "accessPasswordHash" = 'x' WHERE id = $1"#)
        .bind(&file)
        .execute(&ctx.db)
        .await
        .unwrap();
    let public = Some(json!({ "sharing": "PUBLIC" }));
    let (status, _) = call(&app, "PUT", &sharing_uri, &cookie, public.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    sqlx::query(r#"UPDATE file SET "accessPasswordHash" = NULL WHERE id = $1"#)
        .bind(&file)
        .execute(&ctx.db)
        .await
        .unwrap();
    let (status, _) = call(&app, "PUT", &sharing_uri, &cookie, public).await;
    assert_eq!(status, StatusCode::OK);
    sqlx::query(
        r#"UPDATE drive_link SET "driveFileId" = 'd1', "webViewLink" = 'https://drive.test/d1', status = 'SYNCED'
        WHERE "fileId" = $1"#,
    )
    .bind(&file)
    .execute(&ctx.db)
    .await
    .unwrap();

    // The holder sees the link and error; another reader sees the public link only.
    let (status, state) = call(&app, "GET", &format!("/api/v1/files/{file}/drive"), &cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(state["canLink"], true);
    assert_eq!(state["connected"], true);
    assert_eq!(state["link"]["mine"], true);
    assert_eq!(state["link"]["sharing"], "PUBLIC");
    assert_eq!(state["link"]["webViewLink"], "https://drive.test/d1");
    let (status, _) = call(
        &app,
        "GET",
        &format!("/api/v1/files/{file}/drive"),
        &stranger,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Unlink with removeCopy queues the Drive delete.
    let (status, _) = call(
        &app,
        "DELETE",
        &format!("{link_uri}?removeCopy=true"),
        &cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let jobs = drain_jobs(&ctx).await;
    assert_eq!(
        jobs.last().unwrap(),
        &json!({ "op": "delete", "userId": user, "driveFileId": "d1" })
    );
    let (status, _) = call(
        &app,
        "POST",
        &format!("/api/v1/files/{file}/drive/retry"),
        &cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Disconnect deletes the copies, revokes the grant and unlinks the Google account.
    let (status, _) = call(
        &app,
        "POST",
        &link_uri,
        &cookie,
        Some(json!({ "sharing": "PRIVATE" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    sqlx::query(r#"UPDATE drive_link SET "driveFileId" = 'd2' WHERE "fileId" = $1"#)
        .bind(&file)
        .execute(&ctx.db)
        .await
        .unwrap();
    let (status, body) = call(
        &app,
        "POST",
        "/api/v1/drive/disconnect",
        &cookie,
        Some(json!({ "removeCopies": true })),
    )
    .await;
    assert_eq!(
        (status, body),
        (
            StatusCode::OK,
            json!({ "unlinked": 1, "removed": 1, "failed": 0 })
        )
    );
    assert_eq!(
        *calls.lock().unwrap(),
        ["DELETE /drive/v3/files/d2", "POST /revoke"]
    );
    let accounts: i64 = sqlx::query_scalar(r#"SELECT count(*) FROM account WHERE "userId" = $1"#)
        .bind(&user)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(accounts, 0);
    let actions: Vec<String> = sqlx::query_scalar(
        r#"SELECT action FROM audit_log WHERE "actorId" = $1 ORDER BY "createdAt", action"#,
    )
    .bind(&user)
    .fetch_all(&ctx.db)
    .await
    .unwrap();
    for action in ["drive.link", "drive.sharing", "drive.unlink", "drive.disconnect"] {
        assert!(actions.iter().any(|a| a == action), "{action} in {actions:?}");
    }
    drain_jobs(&ctx).await;
    drop_bucket(&ctx).await;
}
