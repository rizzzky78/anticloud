//! `POST /api/files/bulk-download` through `anticloud_api::app`: a small selection streams a
//! ZIP with its manifest, a large one queues a `BULK_ARCHIVE` job, locked files are left out.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use ::redis::AsyncCommands as _;
use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{StatusCode, header};
use axum::response::Response;
use common::{body_bytes, body_json, ctx, drop_bucket, request, send, sign_in};
use serde_json::json;
use sqlx::PgPool;

async fn upload(app: &Router, cookie: &str, name: &str, bytes: &[u8]) -> String {
    let request = request("POST", "/api/files/upload", Some(cookie))
        .header("content-length", bytes.len())
        .header("content-type", "text/plain")
        .header("x-display-name", name)
        .body(Body::from(bytes.to_vec()))
        .unwrap();
    let response = send(app, request).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    body_json(response).await["id"].as_str().unwrap().to_owned()
}

async fn bulk(app: &Router, cookie: &str, ids: &[String]) -> Response {
    let request = request("POST", "/api/files/bulk-download", Some(cookie))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(json!({ "fileIds": ids }).to_string()))
        .unwrap();
    send(app, request).await
}

/// Entries are stored uncompressed, so names and the manifest appear verbatim in the bytes.
fn contains(haystack: &[u8], needle: &str) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle.as_bytes())
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_small_selection_streams_a_zip_with_its_manifest(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (_, other) = sign_in(&ctx, "VIEWER", None).await;
    let mine = upload(&app, &cookie, "a.txt", b"alpha").await;
    let foreign = upload(&app, &other, "b.txt", b"bravo").await;
    let ids = vec![mine.clone(), mine, foreign.clone(), "no-such-file".to_owned()];

    assert_eq!(bulk(&app, "", &ids).await.status(), StatusCode::UNAUTHORIZED);
    let response = bulk(&app, &cookie, &ids).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/zip");
    assert_eq!(
        response.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename=\"archive.zip\""
    );
    let zip = body_bytes(response).await;
    assert!(zip.starts_with(b"PK"));
    assert!(contains(&zip, "alpha"));
    assert!(!contains(&zip, "bravo"));
    let manifest =
        format!("Bulk Download Manifest\n\n[INCLUDED] a.txt\n[EXCLUDED] ID {foreign}: Access denied\n");
    assert!(contains(&zip, &manifest));
    assert!(!contains(&zip, "b.txt"), "a name the caller may not see");
    assert!(contains(&zip, "[EXCLUDED] ID no-such-file: File not found\n"));
    let audited: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_log WHERE action = 'file.bulk_download' AND \"targetType\" = 'bulk'",
    )
    .fetch_one(&ctx.db)
    .await
    .unwrap();
    assert_eq!(audited, 1);
    forget_jobs(&ctx).await;
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn more_than_fifty_files_queue_an_archive_job(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (user, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let mut ids = Vec::new();
    for i in 0..51 {
        ids.push(upload(&app, &cookie, &format!("f{i}.txt"), b"x").await);
    }

    let response = bulk(&app, &cookie, &ids).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body = body_json(response).await;
    assert_eq!(body["async"], true);
    assert_eq!(body["message"], "Archive job queued. Please poll status.");
    let job_id = body["jobId"].as_str().unwrap().to_owned();
    let payload: serde_json::Value =
        sqlx::query_scalar("SELECT payload FROM job WHERE id = $1 AND type = 'BULK_ARCHIVE'")
            .bind(&job_id)
            .fetch_one(&ctx.db)
            .await
            .unwrap();
    assert_eq!(payload, json!({ "fileIds": ids, "userId": user }));

    forget_jobs(&ctx).await;
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn locked_files_are_left_out_up_front(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, owner) = sign_in(&ctx, "VIEWER", None).await;
    let (_, viewer) = sign_in(&ctx, "VIEWER", None).await;
    let id = upload(&app, &owner, "secret.txt", b"s").await;
    // A public file with an access password: readable, but locked without the unlock cookie.
    sqlx::query(r#"UPDATE file SET visibility = 'PUBLIC', "accessPasswordHash" = 'x' WHERE id = $1"#)
        .bind(&id)
        .execute(&ctx.db)
        .await
        .unwrap();

    let response = bulk(&app, &viewer, &[id]).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(response).await["message"],
        "Selected files are password protected"
    );
    let response = bulk(&app, &viewer, &[]).await;
    assert_eq!(body_json(response).await["message"], "No files selected");
    forget_jobs(&ctx).await;
    drop_bucket(&ctx).await;
}

/// Drop the job ids the producers pushed onto the shared `job:*` lanes.
async fn forget_jobs(ctx: &Ctx) {
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM job")
        .fetch_all(&ctx.db)
        .await
        .unwrap();
    let mut conn = ctx.redis.conn();
    for id in ids {
        let _: i64 = conn.lrem("job:queue", 0, &id).await.unwrap();
        let _: i64 = conn.lrem("job:scan:queue", 0, &id).await.unwrap();
    }
}
