//! Regressions of the G7 security review (`backend/docs/g7-audit.md`, "Security review"). Each
//! test replays the scenario of one finding through the full router; the races are made
//! deterministic with a row lock or a barrier instead of timing.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use std::sync::Arc;
use std::time::Duration;

use anticloud_core::content::prune_versions;
use anticloud_core::ctx::Ctx;
use anticloud_core::share_links::{OtpCheck, issue_share_otp, verify_share_otp};
use axum::Router;
use axum::body::{Body, Bytes};
use axum::http::{StatusCode, header};
use axum::response::Response;
use common::{body_bytes, body_json, ctx, drop_bucket, object_keys, request, send, sign_in, test_id};
use serde_json::{Value, json};
use sqlx::PgPool;
use tokio::sync::Barrier;

/// Long enough for a request to reach the row lock the test holds.
const UNTIL_BLOCKED: Duration = Duration::from_millis(700);

async fn call(app: &Router, method: &str, uri: &str, cookie: &str, body: &Value) -> Response {
    let request = request(method, uri, Some(cookie))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    send(app, request).await
}

async fn status(app: &Router, method: &str, uri: &str, cookie: &str, body: &Value) -> StatusCode {
    call(app, method, uri, cookie, body).await.status()
}

async fn get(app: &Router, uri: &str, cookie: &str) -> Response {
    send(
        app,
        request("GET", uri, Some(cookie)).body(Body::empty()).unwrap(),
    )
    .await
}

/// A stored file with real bytes; returns `(id, object key)`.
async fn file(ctx: &Ctx, owner: &str, folder: &str, name: &str, content: &[u8]) -> (String, String) {
    let (id, key) = (test_id(), format!("files/2026/01/01/{}", test_id()));
    ctx.storage
        .put_stream(&key, content, Some(content.len() as u64), "text/plain")
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size, sha256, "updatedAt")
        VALUES ($1, $2, $3, $4, $5, 'text/plain', $6, $7, now())"#,
    )
    .bind(&id)
    .bind(owner)
    .bind(name)
    .bind(folder)
    .bind(&key)
    .bind(i64::try_from(content.len()).unwrap())
    .bind(format!("sha-{name}"))
    .execute(&ctx.db)
    .await
    .unwrap();
    (id, key)
}

/// A history row with its own object; returns `(version id, object key)`.
async fn version(ctx: &Ctx, file_id: &str, number: i32, content: &[u8]) -> (String, String) {
    let (id, key) = (test_id(), format!("files/2026/01/01/{}", test_id()));
    ctx.storage
        .put_stream(&key, content, Some(content.len() as u64), "text/plain")
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "uploadedAt")
        VALUES ($1, $2, $3, $4, 'text/plain', $5, now())"#,
    )
    .bind(&id)
    .bind(file_id)
    .bind(number)
    .bind(&key)
    .bind(i64::try_from(content.len()).unwrap())
    .execute(&ctx.db)
    .await
    .unwrap();
    (id, key)
}

async fn exec(ctx: &Ctx, sql: &'static str, id: &str) {
    sqlx::query(sql).bind(id).execute(&ctx.db).await.unwrap();
}

async fn folder(ctx: &Ctx, path: &str, owner: &str, isolated: bool) {
    sqlx::query(r#"INSERT INTO folder (id, path, name, "ownerId", isolated) VALUES ($1, $2, $3, $4, $5)"#)
        .bind(test_id())
        .bind(path)
        .bind(path.rsplit('/').next().unwrap())
        .bind(owner)
        .bind(isolated)
        .execute(&ctx.db)
        .await
        .unwrap();
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_folder_cannot_be_created_or_moved_over_other_peoples_files(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (mallory, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (victim, _) = sign_in(&ctx, "VIEWER", None).await;
    let (live, _) = file(&ctx, &victim, "/docs/pay", "salary.txt", b"secret").await;
    let (trashed, _) = file(&ctx, &victim, "/old", "gone.txt", b"secret").await;
    exec(
        &ctx,
        r#"UPDATE file SET "deletedAt" = now() WHERE id = $1"#,
        &trashed,
    )
    .await;
    folder(&ctx, "/team/hr", &victim, false).await;
    folder(&ctx, "/mine", &mallory, false).await;
    folder(&ctx, "/mine/old", &mallory, false).await;

    for name in ["docs", "old", "team"] {
        let body = json!({ "parentPath": "/", "name": name });
        assert_eq!(
            status(&app, "POST", "/api/v1/folders", &cookie, &body).await,
            StatusCode::CONFLICT,
            "{name}"
        );
    }
    let onto_trash = json!({ "path": "/mine/old", "newParentPath": "/" });
    assert_eq!(
        status(&app, "POST", "/api/v1/folders/move", &cookie, &onto_trash).await,
        StatusCode::CONFLICT
    );
    for id in [&live, &trashed] {
        assert_ne!(
            get(&app, &format!("/api/files/{id}"), &cookie).await.status(),
            StatusCode::OK
        );
    }

    // The caller's own files, live or trashed, never stand in the way.
    file(&ctx, &mallory, "/notes", "a.txt", b"mine").await;
    let (own, _) = file(&ctx, &mallory, "/drafts", "b.txt", b"mine").await;
    exec(&ctx, r#"UPDATE file SET "deletedAt" = now() WHERE id = $1"#, &own).await;
    for name in ["notes", "drafts", "brand-new"] {
        let body = json!({ "parentPath": "/", "name": name });
        assert_eq!(
            status(&app, "POST", "/api/v1/folders", &cookie, &body).await,
            StatusCode::OK,
            "{name}"
        );
    }
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_version_restored_meanwhile_keeps_its_object(db: PgPool) {
    let ctx = ctx(db, &[("FILE_VERSION_LIMIT", "1")]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;

    // A restore holds the version row while a delete (then a prune) of the same version waits.
    for prune in [false, true] {
        let (id, _) = file(&ctx, &owner, "/", "live.txt", b"live").await;
        version(&ctx, &id, 9, b"newest").await;
        let (vid, key) = version(&ctx, &id, 1, b"restored").await;
        let mut restore = ctx.db.begin().await.unwrap();
        sqlx::query("DELETE FROM file_version WHERE id = $1")
            .bind(&vid)
            .execute(&mut *restore)
            .await
            .unwrap();
        sqlx::query(r#"UPDATE file SET "objectKey" = $2 WHERE id = $1"#)
            .bind(&id)
            .bind(&key)
            .execute(&mut *restore)
            .await
            .unwrap();
        let uri = format!("/api/v1/files/{id}/versions/{vid}");
        let racing = async {
            if prune {
                assert_eq!(prune_versions(&ctx, &id).await, 0);
            } else {
                assert_eq!(
                    status(&app, "DELETE", &uri, &cookie, &Value::Null).await,
                    StatusCode::NOT_FOUND
                );
            }
        };
        let commit = async {
            tokio::time::sleep(UNTIL_BLOCKED).await;
            restore.commit().await.unwrap();
        };
        tokio::join!(racing, commit);
        assert!(
            ctx.storage.stat(&key).await.unwrap().is_some(),
            "the live object survives (prune: {prune})"
        );
    }

    // The other way round: a version deleted meanwhile cannot be restored.
    let (id, live_key) = file(&ctx, &owner, "/", "live.txt", b"live").await;
    let (vid, _) = version(&ctx, &id, 1, b"deleted").await;
    let mut delete = ctx.db.begin().await.unwrap();
    sqlx::query("DELETE FROM file_version WHERE id = $1")
        .bind(&vid)
        .execute(&mut *delete)
        .await
        .unwrap();
    let uri = format!("/api/v1/files/{id}/versions/{vid}/restore");
    let commit = async {
        tokio::time::sleep(UNTIL_BLOCKED).await;
        delete.commit().await.unwrap();
    };
    let (restored, ()) = tokio::join!(status(&app, "POST", &uri, &cookie, &Value::Null), commit);
    assert_eq!(restored, StatusCode::NOT_FOUND);
    let key: String = sqlx::query_scalar(r#"SELECT "objectKey" FROM file WHERE id = $1"#)
        .bind(&id)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(key, live_key);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_failed_prune_never_removes_the_new_content(db: PgPool) {
    let ctx = ctx(db, &[("FILE_VERSION_LIMIT", "1")]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (id, _) = file(&ctx, &owner, "/", "live.txt", b"live").await;
    version(&ctx, &id, 0, b"older").await;
    for sql in [
        "CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'no prune'; END $$",
        "CREATE TRIGGER refuse BEFORE DELETE ON file_version FOR EACH ROW EXECUTE FUNCTION refuse()",
    ] {
        sqlx::query(sql).execute(&ctx.db).await.unwrap();
    }

    let replace = request("PUT", &format!("/api/files/{id}/replace"), Some(&cookie))
        .header("content-length", 3)
        .header("content-type", "text/plain")
        .body(Body::from("new"))
        .unwrap();
    assert_eq!(send(&app, replace).await.status(), StatusCode::OK);
    let served = get(&app, &format!("/api/files/{id}"), &cookie).await;
    assert_eq!(served.status(), StatusCode::OK);
    assert_eq!(body_bytes(served).await, b"new");
    drop_bucket(&ctx).await;
}
