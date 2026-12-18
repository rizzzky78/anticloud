//! R8.3 / R8.4 acceptance through the full router: job status visibility, the superadmin jobs
//! console with filters, paging and retry onto the right lane, the superadmin recycle bin and
//! the Prometheus scrape behind `CRON_SECRET`.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use ::redis::AsyncCommands as _;
use anticloud_core::ctx::Ctx;
use axum::body::Body;
use axum::http::{StatusCode, header};
use common::{body_bytes, body_json, ctx, drop_bucket, request, send, sign_in, test_id};
use serde_json::json;
use sqlx::PgPool;

const CRON: &str = "test-cron-secret-0123";

async fn insert_job(
    ctx: &Ctx,
    kind: &str,
    status: &str,
    payload: serde_json::Value,
    created: &str,
) -> String {
    let id = format!("job{}", test_id());
    sqlx::query(
        r#"INSERT INTO job (id, type, status, payload, result, error, attempts, "maxAttempts", "createdAt", "updatedAt")
        VALUES ($1, $2::"JobType", $3::"JobStatus", $4, $5, 'S3 internal failure at bucket x', 3, 3, $6::timestamp, now())"#,
    )
    .bind(&id)
    .bind(kind)
    .bind(status)
    .bind(payload)
    .bind(json!({ "archiveKey": "archives/2026/01/01/a.zip", "files": 2 }))
    .bind(created)
    .execute(&ctx.db)
    .await
    .unwrap();
    id
}

#[sqlx::test(migrations = "../../migrations")]
async fn job_status_is_visible_to_its_requester_and_admins_only(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, owner_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (_, stranger) = sign_in(&ctx, "VIEWER", None).await;
    let (_, admin) = sign_in(&ctx, "ADMIN", None).await;
    let job = insert_job(
        &ctx,
        "BULK_ARCHIVE",
        "FAILED",
        json!({ "userId": owner }),
        "2026-03-07 10:00:00",
    )
    .await;
    let uri = format!("/api/v1/jobs/{job}");

    let mine = send(
        &app,
        request("GET", &uri, Some(&owner_cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(mine.status(), StatusCode::OK);
    let mine = body_json(mine).await;
    assert_eq!(mine["type"], "BULK_ARCHIVE");
    assert_eq!(mine["status"], "FAILED");
    assert_eq!(mine["result"], json!({ "files": 2 }), "archiveKey is stripped");
    assert_eq!(mine["error"], "The job failed. Please try again.");
    assert_eq!(mine["createdAt"], "2026-03-07T10:00:00.000Z");

    let as_admin = body_json(
        send(
            &app,
            request("GET", &uri, Some(&admin)).body(Body::empty()).unwrap(),
        )
        .await,
    )
    .await;
    assert_eq!(as_admin["error"], "S3 internal failure at bucket x");

    let foreign = send(
        &app,
        request("GET", &uri, Some(&stranger)).body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(foreign.status(), StatusCode::FORBIDDEN);
    assert_eq!(body_json(foreign).await["message"], "Access denied to this job");
    let missing = send(
        &app,
        request("GET", "/api/v1/jobs/nope", Some(&owner_cookie))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let anonymous = send(&app, request("GET", &uri, None).body(Body::empty()).unwrap()).await;
    assert_eq!(anonymous.status(), StatusCode::UNAUTHORIZED);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn jobs_console_filters_pages_and_retries_onto_the_scan_lane(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, superadmin) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (_, admin) = sign_in(&ctx, "ADMIN", None).await;
    let scan = insert_job(
        &ctx,
        "VIRUS_SCAN",
        "DEAD_LETTER",
        json!({ "objectKey": "files/x" }),
        "2026-03-07 10:00:03",
    )
    .await;
    let thumb = insert_job(
        &ctx,
        "THUMBNAIL",
        "COMPLETED",
        json!({ "fileId": "f" }),
        "2026-03-07 10:00:02",
    )
    .await;
    let thumb_failed = insert_job(
        &ctx,
        "THUMBNAIL",
        "FAILED",
        json!({ "fileId": "g" }),
        "2026-03-07 10:00:01",
    )
    .await;

    let get = |uri: &str, cookie: &str| request("GET", uri, Some(cookie)).body(Body::empty()).unwrap();
    assert_eq!(
        send(&app, get("/api/v1/admin/jobs", &admin)).await.status(),
        StatusCode::FORBIDDEN
    );

    let first = body_json(send(&app, get("/api/v1/admin/jobs?limit=2", &superadmin)).await).await;
    let ids: Vec<&str> = first["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|j| j["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [scan.as_str(), thumb.as_str()]);
    assert_eq!(first["jobs"][0]["payload"], json!({ "objectKey": "files/x" }));
    assert!(first["queueDepth"].is_u64() && first["cacheHitRate"].is_number());
    let cursor = first["nextCursor"].as_str().unwrap();
    let second = body_json(
        send(
            &app,
            get(
                &format!("/api/v1/admin/jobs?limit=2&cursor={cursor}"),
                &superadmin,
            ),
        )
        .await,
    )
    .await;
    assert_eq!(second["jobs"][0]["id"], thumb_failed.as_str());
    assert_eq!(second["nextCursor"], serde_json::Value::Null);

    let filtered = body_json(
        send(
            &app,
            get("/api/v1/admin/jobs?type=THUMBNAIL&status=FAILED", &superadmin),
        )
        .await,
    )
    .await;
    assert_eq!(filtered["jobs"].as_array().unwrap().len(), 1);
    assert_eq!(filtered["jobs"][0]["id"], thumb_failed.as_str());
    let bad = send(&app, get("/api/v1/admin/jobs?limit=500", &superadmin)).await;
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    let post = |uri: &str, cookie: &str| request("POST", uri, Some(cookie)).body(Body::empty()).unwrap();
    let not_dead = send(
        &app,
        post(&format!("/api/v1/admin/jobs/{thumb}/retry"), &superadmin),
    )
    .await;
    assert_eq!(not_dead.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        body_json(not_dead).await["message"],
        "Only failed or dead-lettered jobs can be retried"
    );
    let forbidden = send(&app, post(&format!("/api/v1/admin/jobs/{scan}/retry"), &admin)).await;
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let retried = send(
        &app,
        post(&format!("/api/v1/admin/jobs/{scan}/retry"), &superadmin),
    )
    .await;
    assert_eq!(retried.status(), StatusCode::OK);
    assert_eq!(body_json(retried).await, json!({ "jobId": scan }));
    let (status, attempts): (String, i32) =
        sqlx::query_as(r"SELECT status::text, attempts FROM job WHERE id = $1")
            .bind(&scan)
            .fetch_one(&ctx.db)
            .await
            .unwrap();
    assert_eq!((status.as_str(), attempts), ("PENDING", 0));
    let mut conn = ctx.redis.conn();
    let scan_lane: Vec<String> = conn.lrange("job:scan:queue", 0, -1).await.unwrap();
    let default_lane: Vec<String> = conn.lrange("job:queue", 0, -1).await.unwrap();
    let _: i64 = conn.lrem("job:scan:queue", 0, &scan).await.unwrap();
    assert!(
        scan_lane.contains(&scan),
        "a VIRUS_SCAN job goes back to job:scan:queue"
    );
    assert!(!default_lane.contains(&scan));
    let audited: i64 = sqlx::query_scalar(
        r#"SELECT COUNT(*) FROM audit_log WHERE action = 'job.retry' AND "targetId" = $1"#,
    )
    .bind(&scan)
    .fetch_one(&ctx.db)
    .await
    .unwrap();
    assert_eq!(audited, 1);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn recycle_bin_lists_every_owners_trash_inside_the_window(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, superadmin) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (owner, viewer) = sign_in(&ctx, "VIEWER", None).await;
    for (name, owner_id, days_ago) in [
        ("recent.txt", Some(owner.as_str()), 2),
        ("old.txt", Some(owner.as_str()), 40),
        ("orphan.txt", None, 1),
    ] {
        sqlx::query(
            r#"INSERT INTO file (id, "displayName", "objectKey", "mimeType", size, "ownerId", "deletedAt")
            VALUES ($1, $2, $1, 'text/plain', 7, $3, now() - make_interval(days => $4))"#,
        )
        .bind(format!("f{}", test_id()))
        .bind(name)
        .bind(owner_id)
        .bind(days_ago)
        .execute(&ctx.db)
        .await
        .unwrap();
    }

    let denied = send(
        &app,
        request("GET", "/api/v1/admin/recycle-bin", Some(&viewer))
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(denied.status(), StatusCode::FORBIDDEN);
    let page = body_json(
        send(
            &app,
            request("GET", "/api/v1/admin/recycle-bin", Some(&superadmin))
                .body(Body::empty())
                .unwrap(),
        )
        .await,
    )
    .await;
    let files = page["files"].as_array().unwrap();
    let names: Vec<&str> = files.iter().map(|f| f["displayName"].as_str().unwrap()).collect();
    assert_eq!(
        names,
        ["orphan.txt", "recent.txt"],
        "newest deletion first, 40-day-old excluded"
    );
    assert_eq!(files[0]["owner"], serde_json::Value::Null);
    assert_eq!(
        files[1]["owner"],
        json!({ "name": "Test User", "email": format!("{owner}@example.com") })
    );
    assert_eq!(files[1]["size"], "7");
    assert_eq!(page["nextCursor"], serde_json::Value::Null);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn metrics_need_the_cron_bearer_and_report_scan_and_clamd_gauges(db: PgPool) {
    // clamd is configured but unreachable: the gauge is present and 0.
    let ctx = ctx(db, &[("CLAMAV_HOST", "127.0.0.1"), ("CLAMAV_PORT", "1")]).await;
    let app = anticloud_api::app(ctx.clone());
    sqlx::query(
        r#"INSERT INTO file (id, "displayName", "objectKey", "mimeType", size, "scanStatus")
        VALUES ('m1', 'a', 'm1', 'text/plain', 1, 'INFECTED'), ('m2', 'b', 'm2', 'text/plain', 1, 'PENDING'),
               ('m3', 'c', 'm3', 'text/plain', 1, 'PENDING')"#,
    )
    .execute(&ctx.db)
    .await
    .unwrap();

    let scrape = |auth: Option<&str>| {
        let mut builder = request("GET", "/api/metrics", None);
        if let Some(auth) = auth {
            builder = builder.header("authorization", auth);
        }
        builder.body(Body::empty()).unwrap()
    };
    let denied = send(&app, scrape(Some("Bearer wrong"))).await;
    assert_eq!(denied.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(body_bytes(denied).await, b"Unauthorized");
    assert_eq!(send(&app, scrape(None)).await.status(), StatusCode::UNAUTHORIZED);

    let ok = send(&app, scrape(Some(&format!("Bearer {CRON}")))).await;
    assert_eq!(ok.status(), StatusCode::OK);
    assert_eq!(
        ok.headers()[header::CONTENT_TYPE],
        "text/plain; version=0.0.4; charset=utf-8"
    );
    assert_eq!(
        ok.headers()[header::CACHE_CONTROL],
        "no-store, no-cache, must-revalidate, proxy-revalidate"
    );
    let text = String::from_utf8(body_bytes(ok).await).unwrap();
    assert!(text.contains("\nanticloud_files_infected 1\n"), "{text}");
    assert!(text.contains("\nanticloud_files_scan_pending 2\n"), "{text}");
    assert!(text.contains("\nanticloud_files_scan_failed 0\n"), "{text}");
    assert!(text.ends_with("\nanticloud_clamav_up 0\n"), "{text}");
    for name in [
        "anticloud_http_requests_total",
        "anticloud_job_queue_depth",
        "anticloud_job_failures_total",
    ] {
        assert!(text.contains(&format!("# TYPE {name} ")), "{name} missing");
    }
    drop_bucket(&ctx).await;
}
