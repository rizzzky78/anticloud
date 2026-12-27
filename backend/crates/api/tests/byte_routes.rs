//! R4.3 / R4.4 acceptance through the full router (`anticloud_api::app`, edge layers
//! included) on a fresh database per test, the dev Redis and a MinIO bucket per test.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use std::io::Cursor;

use anticloud_core::ctx::Ctx;
use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use axum::response::Response;
use common::{body_bytes, body_json, ctx, drop_bucket, object_keys, request, send, sign_in};
use sha2::{Digest, Sha256};
use sqlx::PgPool;

async fn upload(app: &Router, cookie: &str, name: &str, mime: &str, bytes: &[u8]) -> Response {
    let request = request("POST", "/api/files/upload", Some(cookie))
        .header("content-length", bytes.len())
        .header("content-type", mime)
        .header("x-display-name", name)
        .body(Body::from(bytes.to_vec()))
        .unwrap();
    send(app, request).await
}

async fn upload_ok(app: &Router, cookie: &str, bytes: &[u8]) -> String {
    let response = upload(app, cookie, "notes.txt", "text/plain", bytes).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    body_json(response).await["id"].as_str().unwrap().to_owned()
}

async fn audits(ctx: &Ctx, action: &str) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM audit_log WHERE action = $1")
        .bind(action)
        .fetch_one(&ctx.db)
        .await
        .unwrap()
}

#[sqlx::test(migrations = "../../migrations")]
async fn upload_then_download_whole_and_ranged(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let data = b"hello range world, 0123456789".to_vec();

    let response = upload(&app, &cookie, "r%C3%A9sum%C3%A9.txt", "text/plain", &data).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let created = body_json(response).await;
    assert_eq!(created["sha256"], hex::encode(Sha256::digest(&data)));
    assert_eq!(created["scanStatus"], serde_json::Value::Null);
    assert_eq!(created["duplicates"], serde_json::json!([]));
    let id = created["id"].as_str().unwrap();
    let name: String = sqlx::query_scalar(r#"SELECT "displayName" FROM file WHERE id = $1"#)
        .bind(id)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(name, "résumé.txt");

    let whole = send(
        &app,
        request("GET", &format!("/api/files/{id}"), Some(&cookie))
            .header("x-client-ip", "203.0.113.7")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(whole.status(), StatusCode::OK);
    let h = whole.headers().clone();
    assert_eq!(h[header::CONTENT_TYPE], "text/plain; charset=utf-8");
    assert_eq!(h[header::CONTENT_LENGTH], data.len().to_string());
    assert_eq!(h[header::ACCEPT_RANGES], "bytes");
    assert_eq!(h[header::CACHE_CONTROL], "private, no-cache");
    assert_eq!(h["x-content-type-options"], "nosniff");
    assert!(
        h[header::CONTENT_SECURITY_POLICY]
            .to_str()
            .unwrap()
            .starts_with("sandbox")
    );
    assert_eq!(body_bytes(whole).await, data);

    let ranged = request("GET", &format!("/api/files/{id}"), Some(&cookie))
        .header("range", "bytes=6-10")
        .body(Body::empty())
        .unwrap();
    let ranged = send(&app, ranged).await;
    assert_eq!(ranged.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        ranged.headers()[header::CONTENT_RANGE],
        format!("bytes 6-10/{}", data.len())
    );
    assert_eq!(ranged.headers()[header::CONTENT_LENGTH], "5");
    assert_eq!(body_bytes(ranged).await, b"range");

    let suffix = request("GET", &format!("/api/files/{id}?download=1"), Some(&cookie))
        .header("range", "bytes=-4")
        .body(Body::empty())
        .unwrap();
    let suffix = send(&app, suffix).await;
    assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(suffix.headers()[header::CONTENT_TYPE], "application/octet-stream");
    assert_eq!(body_bytes(suffix).await, b"6789");

    // Seeking (range not starting at 0) is not audited again.
    assert_eq!(audits(&ctx, "file.view").await, 1);
    assert_eq!(audits(&ctx, "file.download").await, 0);
    let ip: Option<String> = sqlx::query_scalar("SELECT ip FROM audit_log WHERE action = 'file.view'")
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(ip.as_deref(), Some("203.0.113.7"), "a view records its address");
    assert_eq!(audits(&ctx, "file.upload").await, 1);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn private_files_answer_guests_like_missing_ones(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let id = upload_ok(&app, &cookie, b"secret").await;

    let guest = send(
        &app,
        request("GET", &format!("/api/files/{id}"), None)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    let missing = send(
        &app,
        request("GET", "/api/files/00000000-0000-4000-8000-000000000000", None)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(guest.status(), StatusCode::NOT_FOUND);
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    assert_eq!(body_bytes(guest).await, body_bytes(missing).await);

    let (_, other) = sign_in(&ctx, "VIEWER", None).await;
    let foreign = send(
        &app,
        request("GET", &format!("/api/files/{id}"), Some(&other))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(foreign.status(), StatusCode::NOT_FOUND);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn quota_overflow_is_refused_before_any_byte_is_stored(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (user, cookie) = sign_in(&ctx, "VIEWER", Some(10)).await;

    let response = upload(&app, &cookie, "big.txt", "text/plain", &[b'x'; 100]).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = body_json(response).await;
    assert_eq!(body["code"], "BAD_REQUEST");
    assert!(
        body["message"]
            .as_str()
            .unwrap()
            .starts_with("Storage quota exceeded")
    );
    assert_eq!(object_keys(&ctx).await, Vec::<String>::new());
    let rows: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM file WHERE "ownerId" = $1"#)
        .bind(&user)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(rows, 0);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn wrong_content_length_is_400_and_nothing_is_kept(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;

    for (declared, actual) in [(100usize, 50usize), (10, 50)] {
        let request = request("POST", "/api/files/upload", Some(&cookie))
            .header("content-length", declared)
            .header("content-type", "text/plain")
            .header("x-display-name", "short.txt")
            .body(Body::from(vec![b'y'; actual]))
            .unwrap();
        let response = send(&app, request).await;
        assert_eq!(
            response.status(),
            StatusCode::BAD_REQUEST,
            "{declared} vs {actual}"
        );
        assert_eq!(
            body_json(response).await["message"],
            "Upload was incomplete. Please try again."
        );
    }
    let missing = request("POST", "/api/files/upload", Some(&cookie))
        .header("x-display-name", "none.txt")
        .body(Body::from("abc"))
        .unwrap();
    let missing = send(&app, missing).await;
    assert_eq!(
        body_json(missing).await["message"],
        "Content-Length header is required"
    );

    assert_eq!(object_keys(&ctx).await, Vec::<String>::new());
    let uploads = ctx
        .storage
        .client()
        .list_multipart_uploads()
        .bucket(ctx.storage.bucket())
        .send()
        .await
        .unwrap();
    assert_eq!(uploads.uploads().len(), 0);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn replace_keeps_at_most_the_version_limit_and_deletes_pruned_objects(db: PgPool) {
    let ctx = ctx(db, &[("FILE_VERSION_LIMIT", "2")]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let id = upload_ok(&app, &cookie, b"v1").await;

    for n in 2..=5 {
        let body = format!("v{n}");
        let request = request("PUT", &format!("/api/files/{id}/replace"), Some(&cookie))
            .header("content-length", body.len())
            .header("content-type", "text/plain")
            .body(Body::from(body))
            .unwrap();
        let response = send(&app, request).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body_json(response).await,
            serde_json::json!({ "id": id, "version": n, "scanStatus": null, "duplicates": [] })
        );
    }

    let versions: Vec<(String, i32, String)> = sqlx::query_as(
        r#"SELECT id, version, "objectKey" FROM file_version WHERE "fileId" = $1 ORDER BY version"#,
    )
    .bind(&id)
    .fetch_all(&ctx.db)
    .await
    .unwrap();
    assert_eq!(versions.iter().map(|v| v.1).collect::<Vec<_>>(), [3, 4]);
    let live_key: String = sqlx::query_scalar(r#"SELECT "objectKey" FROM file WHERE id = $1"#)
        .bind(&id)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    let mut expected: Vec<String> = versions.iter().map(|v| v.2.clone()).chain([live_key]).collect();
    let mut stored = object_keys(&ctx).await;
    expected.sort();
    stored.sort();
    assert_eq!(stored, expected, "pruned version objects are deleted");

    let (version_id, version, _) = &versions[0];
    let old = send(
        &app,
        request(
            "GET",
            &format!("/api/files/{id}/versions/{version_id}"),
            Some(&cookie),
        )
        .body(Body::empty())
        .unwrap(),
    )
    .await;
    assert_eq!(old.status(), StatusCode::OK);
    assert!(
        old.headers()[header::CONTENT_DISPOSITION]
            .to_str()
            .unwrap()
            .contains(&format!("v{version} - notes.txt"))
    );
    assert_eq!(body_bytes(old).await, b"v3");

    let (_, stranger) = sign_in(&ctx, "VIEWER", None).await;
    let denied = request("PUT", &format!("/api/files/{id}/replace"), Some(&stranger))
        .header("content-length", 1)
        .body(Body::from("x"))
        .unwrap();
    let denied = send(&app, denied).await;
    assert_eq!(denied.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body_json(denied).await,
        serde_json::json!({ "code": "NOT_FOUND", "message": "Not found" })
    );
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn scan_gate_and_permanent_links(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let id = upload_ok(&app, &cookie, b"public bytes").await;
    let token = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    sqlx::query(r#"UPDATE file SET visibility = 'PUBLIC', "permanentUrlToken" = $2 WHERE id = $1"#)
        .bind(&id)
        .bind(token)
        .execute(&ctx.db)
        .await
        .unwrap();

    let public = send(
        &app,
        request("GET", &format!("/api/files/p/{token}"), None)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(public.status(), StatusCode::OK);
    assert_eq!(
        public.headers()[header::CACHE_CONTROL],
        "public, max-age=300, stale-while-revalidate=60"
    );
    assert_eq!(body_bytes(public).await, b"public bytes");
    assert_eq!(audits(&ctx, "file.permanent_url_serve").await, 1);

    sqlx::query(r#"UPDATE file SET "scanStatus" = 'INFECTED' WHERE id = $1"#)
        .bind(&id)
        .execute(&ctx.db)
        .await
        .unwrap();
    let infected = send(
        &app,
        request("GET", &format!("/api/files/{id}"), Some(&cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(infected.status(), StatusCode::LOCKED);
    assert_eq!(body_json(infected).await["code"], "INFECTED");
    let preview = send(
        &app,
        request("GET", &format!("/api/files/{id}?preview=1"), Some(&cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(preview.status(), StatusCode::NOT_FOUND);

    sqlx::query(r#"UPDATE file SET "scanStatus" = NULL, visibility = 'PRIVATE' WHERE id = $1"#)
        .bind(&id)
        .execute(&ctx.db)
        .await
        .unwrap();
    let private = send(
        &app,
        request("GET", &format!("/api/files/p/{token}"), None)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(private.status(), StatusCode::NOT_FOUND);
    let junk = send(
        &app,
        request("GET", "/api/files/p/short", None)
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(junk.status(), StatusCode::NOT_FOUND);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn job_archives_download_only_for_their_requester(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (_, other) = sign_in(&ctx, "VIEWER", None).await;
    let key = "archives/2026/01/01/job.zip";
    ctx.storage
        .put_stream(key, &b"PK\x05\x06zip"[..], Some(7), "application/zip")
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO job (id, type, status, payload, result, "maxAttempts", "createdAt", "updatedAt")
        VALUES ('job1', 'BULK_ARCHIVE', 'COMPLETED', $1, $2, 3, '2026-03-07 10:00:00', now())"#,
    )
    .bind(serde_json::json!({ "fileIds": [], "userId": owner }))
    .bind(serde_json::json!({ "archiveKey": key }))
    .execute(&ctx.db)
    .await
    .unwrap();

    let get = |cookie: Option<&str>| {
        request("GET", "/api/jobs/job1/download", cookie)
            .body(Body::empty())
            .unwrap()
    };
    let mine = send(&app, get(Some(&cookie))).await;
    assert_eq!(mine.status(), StatusCode::OK);
    assert_eq!(
        mine.headers()[header::CONTENT_DISPOSITION],
        "attachment; filename=\"archive-2026-03-07.zip\""
    );
    assert_eq!(mine.headers()[header::CACHE_CONTROL], "private, no-store");
    assert_eq!(body_bytes(mine).await, b"PK\x05\x06zip");
    assert_eq!(
        send(&app, get(Some(&other))).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(send(&app, get(None)).await.status(), StatusCode::UNAUTHORIZED);
    drop_bucket(&ctx).await;
}

/// A stand-in for the Next.js auth bridge: answers `refresh-sessions` with `204`.
async fn bridge_stub() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = Router::new().route(
        "/api/internal/auth/refresh-sessions",
        axum::routing::post(|| async { StatusCode::NO_CONTENT }),
    );
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{addr}")
}

#[sqlx::test(migrations = "../../migrations")]
async fn avatars_are_reencoded_served_and_removed(db: PgPool) {
    let bridge = bridge_stub().await;
    let ctx = ctx(db, &[("WEB_INTERNAL_URL", bridge.as_str())]).await;
    let app = anticloud_api::app(ctx.clone());
    let (user, cookie) = sign_in(&ctx, "VIEWER", None).await;

    let mut png = Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(600, 400, image::Rgba([10, 120, 200, 255]))
        .write_to(&mut png, image::ImageFormat::Png)
        .unwrap();
    let png = png.into_inner();
    let post = request("POST", "/api/account/avatar", Some(&cookie))
        .header("content-type", "image/png")
        .header("content-length", png.len())
        .body(Body::from(png))
        .unwrap();
    let posted = send(&app, post).await;
    assert_eq!(posted.status(), StatusCode::OK);
    let image_url = body_json(posted).await["image"].as_str().unwrap().to_owned();
    assert!(image_url.starts_with(&format!("/api/avatars/{user}?v=")));

    let fetched = send(
        &app,
        request("GET", &format!("/api/avatars/{user}"), Some(&cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(fetched.status(), StatusCode::OK);
    assert_eq!(
        fetched.headers()[header::CACHE_CONTROL],
        "private, max-age=86400, immutable"
    );
    let webp = body_bytes(fetched).await;
    let decoded = image::load_from_memory_with_format(&webp, image::ImageFormat::WebP).unwrap();
    assert_eq!((decoded.width(), decoded.height()), (256, 256));

    let bad = request("POST", "/api/account/avatar", Some(&cookie))
        .header("content-type", "text/plain")
        .body(Body::from("nope"))
        .unwrap();
    let bad = send(&app, bad).await;
    assert_eq!(
        body_json(bad).await["message"],
        "Use a PNG, JPEG, WebP, GIF or AVIF image"
    );

    let removed = send(
        &app,
        request("DELETE", "/api/account/avatar", Some(&cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(removed.status(), StatusCode::NO_CONTENT);
    let gone = send(
        &app,
        request("GET", &format!("/api/avatars/{user}"), Some(&cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(gone.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        object_keys(&ctx).await,
        Vec::<String>::new(),
        "previous avatar objects are removed"
    );
    let anonymous = send(
        &app,
        Request::get(format!("/api/avatars/{user}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    drop_bucket(&ctx).await;
}
