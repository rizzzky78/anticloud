//! R8.3/R11.2 scan status, quarantine and cron routes through `anticloud_api::app` on a fresh
//! `#[sqlx::test]` database, the dev Redis and a bucket of their own.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use ::redis::AsyncCommands as _;
use anticloud_core::ctx::Ctx;
use anticloud_core::ids::new_cuid;
use axum::body::Body;
use axum::http::StatusCode;
use common::{body_json, ctx, drop_bucket, request, send, sign_in};
use serde_json::{Value, json};
use sqlx::PgPool;

/// Insert a file owned by `owner` with `status` (a `"ScanStatus"` literal or `None`).
async fn file(ctx: &Ctx, owner: &str, status: Option<&str>) -> (String, String) {
    let id = new_cuid();
    let key = format!("files/test/{id}");
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "objectKey", "mimeType", size, "scanStatus",
            "scanSignature", "scannedAt", "updatedAt")
        VALUES ($1, $2, 'evil.exe', $3, 'application/octet-stream', 68, $4::"ScanStatus",
            CASE WHEN $4 = 'INFECTED' THEN 'Win.Test.EICAR_HDB-1' END, now(), now())"#,
    )
    .bind(&id)
    .bind(owner)
    .bind(&key)
    .bind(status)
    .execute(&ctx.db)
    .await
    .unwrap();
    (id, key)
}

async fn get(app: &axum::Router, uri: &str, cookie: Option<&str>) -> axum::response::Response {
    send(app, request("GET", uri, cookie).body(Body::empty()).unwrap()).await
}

async fn post(app: &axum::Router, uri: &str, cookie: &str) -> axum::response::Response {
    send(
        app,
        request("POST", uri, Some(cookie)).body(Body::empty()).unwrap(),
    )
    .await
}

async fn status_of(ctx: &Ctx, id: &str) -> Option<String> {
    sqlx::query_scalar(r#"SELECT "scanStatus"::text FROM file WHERE id = $1"#)
        .bind(id)
        .fetch_one(&ctx.db)
        .await
        .unwrap()
}

/// Drop the scan job ids the producers pushed onto the shared scan lane.
async fn forget_scan_jobs(ctx: &Ctx) {
    let ids: Vec<String> = sqlx::query_scalar("SELECT id FROM job")
        .fetch_all(&ctx.db)
        .await
        .unwrap();
    let mut conn = ctx.redis.conn();
    for id in ids {
        let _: i64 = conn.lrem("job:scan:queue", 0, &id).await.unwrap();
        let _: i64 = conn.lrem("job:queue", 0, &id).await.unwrap();
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn the_quarantine_lists_flagged_files_for_superadmins_only(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (_, admin) = sign_in(&ctx, "ADMIN", None).await;
    let (owner, _) = sign_in(&ctx, "VIEWER", None).await;
    let (infected, _) = file(&ctx, &owner, Some("INFECTED")).await;
    let (failed, _) = file(&ctx, &owner, Some("FAILED")).await;
    file(&ctx, &owner, Some("CLEAN")).await;

    assert_eq!(
        get(&app, "/api/v1/admin/quarantine", None).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        get(&app, "/api/v1/admin/quarantine", Some(&admin)).await.status(),
        StatusCode::FORBIDDEN
    );
    let response = get(&app, "/api/v1/admin/quarantine", Some(&root)).await;
    assert_eq!(response.status(), StatusCode::OK);
    let page = body_json(response).await;
    assert_eq!(page["scannerEnabled"], false);
    let mut ids: Vec<&str> = page["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["id"].as_str().unwrap())
        .collect();
    ids.sort_unstable();
    let mut expected = [infected.as_str(), failed.as_str()];
    expected.sort_unstable();
    assert_eq!(ids, expected);
    let row = page["files"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["id"] == infected.as_str())
        .unwrap();
    assert_eq!(row["scanSignature"], "Win.Test.EICAR_HDB-1");
    assert_eq!(row["size"], "68");
    assert_eq!(row["owner"]["name"], "Test User");
    assert_eq!(row["uploader"], row["owner"]);
    assert_eq!(page["failedCount"], 1);
    assert_eq!(page["nextCursor"], Value::Null);
    drop_bucket(&ctx).await;
}

/// A flagged older version is listed under its file, although the current content is clean.
#[sqlx::test(migrations = "../../migrations")]
async fn the_quarantine_lists_flagged_versions(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (owner, _) = sign_in(&ctx, "VIEWER", None).await;
    let (id, key) = file(&ctx, &owner, Some("CLEAN")).await;
    let version = new_cuid();
    sqlx::query(
        r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "scanStatus", "uploadedAt")
        VALUES ($1, $2, 1, $3, 'text/plain', 3, 'FAILED', now())"#,
    )
    .bind(&version)
    .bind(&id)
    .bind(format!("{key}-v1"))
    .execute(&ctx.db)
    .await
    .unwrap();

    let page = body_json(get(&app, "/api/v1/admin/quarantine", Some(&root)).await).await;
    assert_eq!(page["files"].as_array().unwrap().len(), 1);
    assert_eq!(page["files"][0]["id"], version.as_str());
    assert_eq!(page["files"][0]["fileId"], id.as_str());
    assert_eq!(page["files"][0]["version"], 1);
    assert_eq!(page["failedCount"], 1);
    drop_bucket(&ctx).await;
}

/// Pages cover every flagged file once, newest verdict first and unscanned files last, although
/// verdicts share a timestamp; the failed count spans pages and ignores the search.
#[sqlx::test(migrations = "../../migrations")]
async fn the_quarantine_is_paged_and_searchable(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (owner, _) = sign_in(&ctx, "VIEWER", None).await;
    let mut tied = Vec::new();
    for status in ["INFECTED", "FAILED", "FAILED"] {
        tied.push(file(&ctx, &owner, Some(status)).await.0);
    }
    let (unscanned, _) = file(&ctx, &owner, Some("FAILED")).await;
    sqlx::query(
        r#"UPDATE file SET "scannedAt" = CASE WHEN id = $1 THEN NULL ELSE '2026-01-01'::timestamp END"#,
    )
    .bind(&unscanned)
    .execute(&ctx.db)
    .await
    .unwrap();

    let (mut seen, mut uri) = (Vec::new(), "/api/v1/admin/quarantine?limit=1".to_owned());
    for _ in 0..4 {
        let page = body_json(get(&app, &uri, Some(&root)).await).await;
        assert_eq!(page["files"].as_array().unwrap().len(), 1);
        assert_eq!(page["failedCount"], 3);
        seen.push(page["files"][0]["id"].as_str().unwrap().to_owned());
        let Some(cursor) = page["nextCursor"].as_str() else {
            uri.clear();
            break;
        };
        uri = format!("/api/v1/admin/quarantine?limit=1&cursor={cursor}");
    }
    assert!(uri.is_empty(), "the last page has no cursor");
    assert_eq!(seen.last(), Some(&unscanned));
    seen.pop();
    seen.sort_unstable();
    tied.sort_unstable();
    assert_eq!(seen, tied);

    let page = body_json(get(&app, "/api/v1/admin/quarantine?q=eicar", Some(&root)).await).await;
    assert_eq!(page["files"].as_array().unwrap().len(), 1);
    assert_eq!(page["failedCount"], 3);
    drop_bucket(&ctx).await;
}

/// Releasing a false positive sets CLEAN, keeps the signature, audits it and tells the uploader.
#[sqlx::test(migrations = "../../migrations")]
async fn release_marks_clean_audits_and_notifies_the_uploader(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (root_id, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (owner, _) = sign_in(&ctx, "VIEWER", None).await;
    let (id, _) = file(&ctx, &owner, Some("INFECTED")).await;

    let response = post(&app, &format!("/api/v1/admin/quarantine/{id}/release"), &root).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body_json(response).await,
        json!({ "fileId": id, "scanStatus": "CLEAN" })
    );
    assert_eq!(status_of(&ctx, &id).await.as_deref(), Some("CLEAN"));
    let signature: Option<String> = sqlx::query_scalar(r#"SELECT "scanSignature" FROM file WHERE id = $1"#)
        .bind(&id)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(signature.as_deref(), Some("Win.Test.EICAR_HDB-1"));
    let audited: (Option<String>, Option<String>) = sqlx::query_as(
        r#"SELECT "actorId", metadata->>'signature' FROM audit_log WHERE action = 'file.scan.released' AND "targetId" = $1"#,
    )
    .bind(&id)
    .fetch_one(&ctx.db)
    .await
    .unwrap();
    assert_eq!(audited, (Some(root_id), Some("Win.Test.EICAR_HDB-1".to_owned())));
    let notified: Vec<String> =
        sqlx::query_scalar(r#"SELECT "userId" FROM notification WHERE type = 'SECURITY' AND "fileId" = $1"#)
            .bind(&id)
            .fetch_all(&ctx.db)
            .await
            .unwrap();
    assert_eq!(notified, [owner]);

    let again = post(&app, &format!("/api/v1/admin/quarantine/{id}/release"), &root).await;
    assert_eq!(again.status(), StatusCode::BAD_REQUEST);
    drop_bucket(&ctx).await;
}

/// Rescans need a scanner; with one, the row goes back to PENDING and a scan is queued.
#[sqlx::test(migrations = "../../migrations")]
async fn rescans_reset_to_pending_and_queue_scans(db: PgPool) {
    let off = ctx(db.clone(), &[]).await;
    let (_, root_off) = sign_in(&off, "SUPERADMIN", None).await;
    let (owner, _) = sign_in(&off, "VIEWER", None).await;
    let (failed, failed_key) = file(&off, &owner, Some("FAILED")).await;
    let response = post(
        &anticloud_api::app(off.clone()),
        &format!("/api/v1/files/{failed}/rescan"),
        &root_off,
    )
    .await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    drop_bucket(&off).await;

    let ctx = ctx(db, &[("CLAMAV_HOST", "clamav")]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (_, viewer) = sign_in(&ctx, "VIEWER", None).await;
    let (other_failed, other_key) = file(&ctx, &owner, Some("FAILED")).await;
    sqlx::query(
        r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "scanStatus", "uploadedAt")
        VALUES ($1, $2, 1, 'files/test/old', 'text/plain', 1, 'FAILED', now())"#,
    )
    .bind(new_cuid())
    .bind(&failed)
    .execute(&ctx.db)
    .await
    .unwrap();

    assert_eq!(
        post(&app, &format!("/api/v1/files/{failed}/rescan"), &viewer)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    let response = post(&app, &format!("/api/v1/files/{failed}/rescan"), &root).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["scanStatus"], "PENDING");
    assert_eq!(status_of(&ctx, &failed).await.as_deref(), Some("PENDING"));

    let response = post(&app, "/api/v1/admin/quarantine/rescan-failed", &root).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await, json!({ "files": 1, "versions": 1 }));
    assert_eq!(status_of(&ctx, &other_failed).await.as_deref(), Some("PENDING"));

    let mut queued: Vec<String> =
        sqlx::query_scalar("SELECT payload->>'objectKey' FROM job WHERE type = 'VIRUS_SCAN'")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
    queued.sort();
    let mut expected = vec![failed_key, other_key, "files/test/old".to_owned()];
    expected.sort();
    assert_eq!(queued, expected);
    forget_scan_jobs(&ctx).await;
    drop_bucket(&ctx).await;
}

/// A rescan queues a scan of an infected file but keeps it blocked until the new verdict, also
/// where unscanned content is served (`CLAMAV_STRICT=false`).
#[sqlx::test(migrations = "../../migrations")]
async fn a_rescan_keeps_an_infected_file_blocked(db: PgPool) {
    let ctx = ctx(db, &[("CLAMAV_HOST", "clamav"), ("CLAMAV_STRICT", "false")]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (id, key) = file(&ctx, &owner, Some("INFECTED")).await;

    let response = post(&app, &format!("/api/v1/files/{id}/rescan"), &root).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await["scanStatus"], "INFECTED");
    assert_eq!(status_of(&ctx, &id).await.as_deref(), Some("INFECTED"));
    let detail = body_json(get(&app, &format!("/api/v1/files/{id}"), Some(&cookie)).await).await;
    assert_eq!(detail["scanBlocked"], "INFECTED");
    let queued: Vec<String> =
        sqlx::query_scalar("SELECT payload->>'objectKey' FROM job WHERE type = 'VIRUS_SCAN'")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
    assert_eq!(queued, [key]);
    forget_scan_jobs(&ctx).await;
    drop_bucket(&ctx).await;
}

/// Only quarantined files can be deleted from the quarantine; the delete is permanent.
#[sqlx::test(migrations = "../../migrations")]
async fn delete_removes_only_quarantined_files(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, root) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (owner, _) = sign_in(&ctx, "VIEWER", None).await;
    let (infected, _) = file(&ctx, &owner, Some("INFECTED")).await;
    let (clean, _) = file(&ctx, &owner, Some("CLEAN")).await;

    let delete = |id: String| {
        request("DELETE", &format!("/api/v1/admin/quarantine/{id}"), Some(&root))
            .body(Body::empty())
            .unwrap()
    };
    let response = send(&app, delete(clean.clone())).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let response = send(&app, delete(infected.clone())).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(body_json(response).await, json!({ "fileId": infected }));
    let left: i64 = sqlx::query_scalar("SELECT count(*) FROM file")
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(left, 1);
    let audited: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE action = 'file.hard_delete' AND metadata->>'source' = 'quarantine'",
    )
    .fetch_one(&ctx.db)
    .await
    .unwrap();
    assert_eq!(audited, 1);
    drop_bucket(&ctx).await;
}

/// The scan status needs a session and read access; a PENDING scan reports its phase.
#[sqlx::test(migrations = "../../migrations")]
async fn scan_status_reports_the_phase_of_a_pending_scan(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (id, _) = file(&ctx, &owner, Some("PENDING")).await;
    let uri = format!("/api/v1/files/{id}/scan-status");
    // Signed out is 401 for a private file too, not the 403 of the access check.
    assert_eq!(get(&app, &uri, None).await.status(), StatusCode::UNAUTHORIZED);
    sqlx::query("UPDATE file SET visibility = 'PUBLIC' WHERE id = $1")
        .bind(&id)
        .execute(&ctx.db)
        .await
        .unwrap();

    assert_eq!(get(&app, &uri, None).await.status(), StatusCode::UNAUTHORIZED);
    let response = get(&app, &uri, Some(&cookie)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body_json(response).await,
        json!({ "scanStatus": "PENDING", "phase": "queued" })
    );
    drop_bucket(&ctx).await;
}

/// The cron route needs the bearer and answers `{ success, ...report }`.
#[sqlx::test(migrations = "../../migrations")]
async fn cron_expire_runs_the_pass_behind_the_bearer(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let wrong = request("GET", "/api/cron/expire", None)
        .header("authorization", "Bearer nope")
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&app, wrong).await.status(), StatusCode::UNAUTHORIZED);

    let secret = secrecy::ExposeSecret::expose_secret(&ctx.config.cron_secret).to_owned();
    let right = request("GET", "/api/cron/expire", None)
        .header("authorization", format!("Bearer {secret}"))
        .body(Body::empty())
        .unwrap();
    let response = send(&app, right).await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = body_json(response).await;
    assert_eq!(body["success"], true);
    for field in [
        "ran",
        "expired",
        "purged",
        "archivesRemoved",
        "sharesRemoved",
        "orphansRemoved",
    ] {
        assert!(body.get(field).is_some(), "missing {field}: {body}");
    }
    drop_bucket(&ctx).await;
}
