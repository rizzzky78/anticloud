//! W3-C acceptance tests (R6.2 stream, R6.3–R6.7) through the full router (`app_with_hub`),
//! on a fresh `#[sqlx::test]` database and the dev Redis. Sessions are Better-Auth records
//! (`fixtures/session.json`) stored under random tokens, so tests never share state.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::collections::HashMap;
use std::time::Duration;

use anticloud_api::app_with_hub;
use anticloud_core::access::{AccessUser, filter_accessible};
use anticloud_core::config::{API_DEFAULT_MAX_CONNECTIONS, Config};
use anticloud_core::crypto::{SESSION_COOKIE, sign_session_cookie};
use anticloud_core::ctx::Ctx;
use anticloud_core::ids::new_cuid;
use anticloud_core::model::Role;
use anticloud_core::notify::{NotificationKind, NotifyInput, encode_payload, notify};
use anticloud_core::realtime::RealtimeHub;
use anticloud_core::search::update_search_vector;
use axum::Router;
use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use http_body_util::BodyExt;
use redis::AsyncCommands;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;

const APP_URL: &str = "http://localhost:3070";
const AUTH_SECRET: &str = "test-better-auth-secret-0123456789abcdef";
const WAIT: Duration = Duration::from_secs(10);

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
        ("BETTER_AUTH_SECRET", AUTH_SECRET.to_owned()),
        ("BETTER_AUTH_URL", APP_URL.to_owned()),
        ("APP_URL", APP_URL.to_owned()),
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

/// A test world: the router, its context and hub.
struct World {
    app: Router,
    ctx: Ctx,
    hub: RealtimeHub,
}

fn world(db: PgPool) -> World {
    let ctx = ctx(db);
    let hub = RealtimeHub::start(&ctx.redis);
    World {
        app: app_with_hub(ctx.clone(), hub.clone()),
        ctx,
        hub,
    }
}

/// `fixtures/session.json`: a captured Better-Auth session record.
#[derive(serde::Deserialize)]
struct Fixture {
    record: String,
}

/// A user row plus a live session; returns (user id, Cookie header).
async fn user(world: &World, name: &str, role: &str) -> (String, String) {
    let id = new_cuid();
    sqlx::query(
        r#"INSERT INTO "user" (id, name, email, username, role) VALUES ($1, $2, $3, $4, $5::"Role")"#,
    )
    .bind(&id)
    .bind(name)
    .bind(format!("{id}@example.test"))
    .bind(format!("u{id}"))
    .bind(role)
    .execute(&world.ctx.db)
    .await
    .unwrap();

    let fixture: Fixture = serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap();
    let mut record: Value = serde_json::from_str(&fixture.record).unwrap();
    record["session"]["expiresAt"] = (chrono::Utc::now() + chrono::Duration::hours(1))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    record["session"]["userId"] = id.clone().into();
    record["user"]["id"] = id.clone().into();
    record["user"]["name"] = name.into();
    record["user"]["role"] = role.into();
    let token = new_cuid();
    let _: () = world
        .ctx
        .redis
        .conn()
        .set_ex(format!("session:{token}"), record.to_string(), 300)
        .await
        .unwrap();
    let cookie = format!(
        "{SESSION_COOKIE}={}",
        sign_session_cookie(&token, &AUTH_SECRET.to_owned().into())
    );
    (id, cookie)
}

async fn file(world: &World, owner: Option<&str>, name: &str, visibility: &str) -> String {
    let id = anticloud_core::ids::new_uuid();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size, visibility)
           VALUES ($1, $2, $3, '/', $1, 'text/plain', 1, $4::"Visibility")"#,
    )
    .bind(&id)
    .bind(owner)
    .bind(name)
    .bind(visibility)
    .execute(&world.ctx.db)
    .await
    .unwrap();
    update_search_vector(&world.ctx.db, &id).await.unwrap();
    id
}

async fn send(
    world: &World,
    method: Method,
    uri: &str,
    cookie: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method.clone())
        .uri(uri)
        .header("sec-fetch-site", "same-origin")
        .header(header::COOKIE, cookie);
    if method != Method::GET {
        request = request.header(header::ORIGIN, APP_URL);
    }
    let request = match body {
        Some(body) => request
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string())),
        None => request.body(Body::empty()),
    }
    .unwrap();
    let response = world.app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, value)
}

async fn get(world: &World, uri: &str, cookie: &str) -> (StatusCode, Value) {
    send(world, Method::GET, uri, cookie, None).await
}

#[sqlx::test(migrations = "../../migrations")]
async fn notifications_page_by_keyset_and_stay_per_user(db: PgPool) {
    let w = world(db);
    let (alice, alice_cookie) = user(&w, "Alice", "VIEWER").await;
    let (bob, bob_cookie) = user(&w, "Bob", "VIEWER").await;

    // Seven rows for Alice (two share a timestamp, so the id breaks the tie) and two for Bob.
    let base = chrono::Utc::now().naive_utc();
    for i in 0..7_i64 {
        let at = base - chrono::Duration::minutes(if i == 6 { 5 } else { i });
        sqlx::query(r#"INSERT INTO notification (id, "userId", type, message, "createdAt") VALUES ($1, $2, 'JOB', $3, $4)"#)
            .bind(new_cuid())
            .bind(&alice)
            .bind(format!("n{i}"))
            .bind(at)
            .execute(&w.ctx.db)
            .await
            .unwrap();
    }
    for i in 0..2 {
        sqlx::query(r#"INSERT INTO notification (id, "userId", type, message) VALUES ($1, $2, 'JOB', $3)"#)
            .bind(new_cuid())
            .bind(&bob)
            .bind(format!("b{i}"))
            .execute(&w.ctx.db)
            .await
            .unwrap();
    }
    let expected: Vec<String> = sqlx::query_scalar(
        r#"SELECT id FROM notification WHERE "userId" = $1 ORDER BY "createdAt" DESC, id DESC"#,
    )
    .bind(&alice)
    .fetch_all(&w.ctx.db)
    .await
    .unwrap();

    let mut seen = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..3 {
        let uri = match &cursor {
            Some(c) => format!("/api/v1/notifications?limit=3&cursor={c}"),
            None => "/api/v1/notifications?limit=3".to_owned(),
        };
        let (status, body) = get(&w, &uri, &alice_cookie).await;
        assert_eq!(status, StatusCode::OK);
        let ids: Vec<String> = body["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids.len(), if page < 2 { 3 } else { 1 });
        seen.extend(ids);
        cursor = body["nextCursor"].as_str().map(str::to_owned);
        assert_eq!(
            cursor.is_some(),
            page < 2,
            "nextCursor only while more pages exist"
        );
    }
    assert_eq!(seen, expected);

    assert_eq!(
        get(&w, "/api/v1/notifications/unread-count", &alice_cookie)
            .await
            .1,
        json!({ "count": 7 })
    );
    let (status, _) = send(
        &w,
        Method::POST,
        &format!("/api/v1/notifications/{}/read", expected[0]),
        &bob_cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "someone else's notification");
    let (status, body) = send(
        &w,
        Method::POST,
        "/api/v1/notifications/read-all",
        &bob_cookie,
        None,
    )
    .await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "success": true })));
    assert_eq!(
        get(&w, "/api/v1/notifications/unread-count", &bob_cookie).await.1,
        json!({ "count": 0 })
    );
    assert_eq!(
        get(&w, "/api/v1/notifications/unread-count", &alice_cookie)
            .await
            .1,
        json!({ "count": 7 }),
        "read-all touched only the caller's rows"
    );
    let (status, _) = send(
        &w,
        Method::POST,
        &format!("/api/v1/notifications/{}/read", expected[0]),
        &alice_cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let unread = get(
        &w,
        "/api/v1/notifications?unreadOnly=true&limit=100",
        &alice_cookie,
    )
    .await
    .1;
    assert_eq!(unread["notifications"].as_array().unwrap().len(), 6);
    w.hub.shutdown();
}

#[sqlx::test(migrations = "../../migrations")]
async fn stream_sends_ready_then_ts_compatible_notifications(db: PgPool) {
    let w = world(db);
    let (alice, cookie) = user(&w, "Alice", "VIEWER").await;
    tokio::time::timeout(WAIT, async {
        while !w.hub.is_connected() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    let request = Request::get("/api/notifications/stream")
        .header(header::COOKIE, &cookie)
        .body(Body::empty())
        .unwrap();
    let response = w.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers()[header::CONTENT_TYPE],
        "text/event-stream; charset=utf-8"
    );
    assert_eq!(
        response.headers()[header::CACHE_CONTROL],
        "no-cache, no-transform"
    );
    assert_eq!(response.headers()["x-accel-buffering"], "no");
    let mut body = response.into_body();
    let mut next_chunk = async || {
        let frame = tokio::time::timeout(WAIT, body.frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap()
    };
    assert_eq!(next_chunk().await, "retry: 5000\nevent: ready\ndata: {}\n\n");

    let input = NotifyInput {
        kind: NotificationKind::Share,
        message: "Bob shared \"plan.md\" with you.",
        file_id: None,
    };
    notify(&w.ctx.db, &w.ctx.redis, [&alice], &input).await.unwrap();
    assert_eq!(
        next_chunk().await,
        format!(
            "event: notification\ndata: {}\n\n",
            encode_payload(&input).unwrap()
        )
    );

    // Shutting the hub down ends the stream, so graceful shutdown never waits on it.
    w.hub.shutdown();
    assert!(tokio::time::timeout(WAIT, body.frame()).await.unwrap().is_none());

    let (status, _) = get(&w, "/api/notifications/stream", "").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[sqlx::test(migrations = "../../migrations")]
async fn tags_autocomplete_ranks_readable_tags_and_feeds_search(db: PgPool) {
    let w = world(db);
    let (alice, cookie) = user(&w, "Alice", "VIEWER").await;
    let (other, _) = user(&w, "Other", "VIEWER").await;
    let a = file(&w, Some(&alice), "a.txt", "PRIVATE").await;
    let b = file(&w, Some(&alice), "b.txt", "PRIVATE").await;
    let hidden = file(&w, Some(&other), "secret.txt", "PRIVATE").await;
    for (f, tag) in [(&a, "Alpha"), (&b, "alpha"), (&a, "alps"), (&b, "beta")] {
        let (status, body) = send(
            &w,
            Method::POST,
            &format!("/api/v1/files/{f}/tags"),
            &cookie,
            Some(json!({ "value": tag })),
        )
        .await;
        assert_eq!((status, body), (StatusCode::OK, json!({ "success": true })));
    }
    // A tag only on someone else's private file is private itself.
    sqlx::query(r"INSERT INTO tag (id, value) VALUES ('t-private', 'alpine')")
        .execute(&w.ctx.db)
        .await
        .unwrap();
    sqlx::query(r#"INSERT INTO file_tag ("fileId", "tagId") VALUES ($1, 't-private')"#)
        .bind(&hidden)
        .execute(&w.ctx.db)
        .await
        .unwrap();

    let (status, body) = get(&w, "/api/tags/autocomplete?q=%20AL%20", &cookie).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "suggestions": ["alpha", "alps"] }));
    assert_eq!(
        get(&w, "/api/tags/autocomplete?q=", &cookie).await.0,
        StatusCode::BAD_REQUEST
    );
    let (status, _) = send(
        &w,
        Method::POST,
        &format!("/api/v1/files/{a}/tags"),
        &cookie,
        Some(json!({ "value": "bad tag" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // The tag change reached the search vector and busted cached results.
    let found = get(&w, "/api/v1/search?q=beta", &cookie).await.1;
    let ids: Vec<&str> = found["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, [b.as_str()]);
    assert_eq!(found["results"][0]["tags"], json!(["alpha", "beta"]));

    let (status, _) = send(
        &w,
        Method::DELETE,
        &format!("/api/v1/files/{b}/tags/BETA"),
        &cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        get(&w, "/api/v1/search?q=beta", &cookie).await.1["results"],
        json!([])
    );
    let (status, _) = send(
        &w,
        Method::DELETE,
        &format!("/api/v1/files/{a}/tags/alps"),
        &cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        get(&w, "/api/tags/autocomplete?q=al", &cookie).await.1,
        json!({ "suggestions": ["alpha"] })
    );

    let audited: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE action IN ('tag.add', 'tag.remove')")
            .fetch_one(&w.ctx.db)
            .await
            .unwrap();
    assert_eq!(audited, 6);
    w.hub.shutdown();
}

#[sqlx::test(migrations = "../../migrations")]
async fn mentions_need_a_file_manager_and_notify(db: PgPool) {
    let w = world(db);
    let (owner, owner_cookie) = user(&w, "Owner", "VIEWER").await;
    let (viewer, viewer_cookie) = user(&w, "Viewer", "VIEWER").await;
    let f = file(&w, Some(&owner), "brief.md", "PUBLIC").await;
    sqlx::query(r#"UPDATE file SET "isMentionRestricted" = true WHERE id = $1"#)
        .bind(&f)
        .execute(&w.ctx.db)
        .await
        .unwrap();

    let uri = format!("/api/v1/files/{f}/mentions");
    let (status, _) = send(
        &w,
        Method::POST,
        &uri,
        &viewer_cookie,
        Some(json!({ "mentionedUserId": viewer })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a non-manager cannot mention on a restricted file"
    );

    let (status, _) = send(
        &w,
        Method::POST,
        &uri,
        &owner_cookie,
        Some(json!({ "mentionedUserId": viewer })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let message: String = sqlx::query_scalar(r#"SELECT message FROM notification WHERE "userId" = $1"#)
        .bind(&viewer)
        .fetch_one(&w.ctx.db)
        .await
        .unwrap();
    assert_eq!(message, "Owner mentioned you in \"brief.md\".");
    // The mention is the access grant on a restricted file.
    assert_eq!(
        get(&w, &format!("/api/v1/files/{f}/note"), &viewer_cookie).await,
        (StatusCode::OK, Value::Null)
    );

    let (status, _) = send(
        &w,
        Method::POST,
        &uri,
        &owner_cookie,
        Some(json!({ "mentionedUserId": "nobody" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = send(
        &w,
        Method::DELETE,
        &format!("{uri}/{viewer}"),
        &owner_cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        get(&w, &format!("/api/v1/files/{f}/note"), &viewer_cookie)
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    w.hub.shutdown();
}

#[sqlx::test(migrations = "../../migrations")]
async fn concurrent_note_saves_from_one_base_let_exactly_one_win(db: PgPool) {
    let w = world(db);
    let (owner, cookie) = user(&w, "Owner", "VIEWER").await;
    let (_, stranger) = user(&w, "Stranger", "VIEWER").await;
    let f = file(&w, Some(&owner), "spec.md", "PRIVATE").await;
    let uri = format!("/api/v1/files/{f}/note");

    let (first, second) = tokio::join!(
        send(
            &w,
            Method::PUT,
            &uri,
            &cookie,
            Some(json!({ "body": "one", "baseVersion": 0 }))
        ),
        send(
            &w,
            Method::PUT,
            &uri,
            &cookie,
            Some(json!({ "body": "two", "baseVersion": 0 }))
        ),
    );
    let mut statuses = [first.0, second.0];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CONFLICT]);
    let conflict = if first.0 == StatusCode::CONFLICT {
        &first.1
    } else {
        &second.1
    };
    assert_eq!(conflict["code"], "CONFLICT");

    let (status, current) = get(&w, &uri, &cookie).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(current["version"], 1);
    assert_eq!(current["authorName"], "Owner");

    let (status, _) = send(
        &w,
        Method::PUT,
        &uri,
        &cookie,
        Some(json!({ "body": "stale", "baseVersion": 0 })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "a stale base is refused");
    let (status, saved) = send(&w, Method::PUT, &uri, &cookie, Some(json!({ "body": "three" }))).await;
    assert_eq!(
        (status, saved["version"].clone()),
        (StatusCode::OK, json!(2)),
        "no base: append like TS"
    );

    let history = get(&w, &format!("{uri}/history"), &cookie).await.1;
    let versions: Vec<i64> = history
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["version"].as_i64().unwrap())
        .collect();
    assert_eq!(versions, [2, 1]);
    assert_eq!(
        get(&w, &format!("{uri}/history"), &stranger).await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(get(&w, &uri, &stranger).await.0, StatusCode::FORBIDDEN);
    w.hub.shutdown();
}

#[sqlx::test(migrations = "../../migrations")]
async fn search_pages_by_keyset_and_never_leaks_denied_files(db: PgPool) {
    let w = world(db);
    let (alice, cookie) = user(&w, "Alice", "VIEWER").await;
    let (other, other_cookie) = user(&w, "Other", "VIEWER").await;
    for i in 0..53 {
        file(&w, Some(&alice), &format!("quarterly report {i}.pdf"), "PRIVATE").await;
    }
    let public = file(&w, Some(&other), "quarterly report public.pdf", "PUBLIC").await;
    file(&w, Some(&other), "quarterly report private.pdf", "PRIVATE").await;

    // The page renders its first results from one address and scrolls on through the other.
    let mut addresses = ["/api/v1/search?", "/api/files?view=search&"].into_iter().cycle();
    let mut ids = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let address = addresses.next().unwrap();
        let uri = match &cursor {
            Some(c) => format!("{address}q=quarterly%20reports&cursor={c}"),
            None => format!("{address}q=quarterly%20reports"),
        };
        let (status, page) = get(&w, &uri, &cookie).await;
        assert_eq!(status, StatusCode::OK);
        for result in page["results"].as_array().unwrap() {
            assert!(result.get("objectKey").is_none() && result.get("permanentUrlToken").is_none());
            ids.push(result["id"].as_str().unwrap().to_owned());
        }
        cursor = page["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(
        ids.len(),
        54,
        "53 own files + the public one, no duplicates across pages"
    );
    assert!(ids.contains(&public));
    let allowed = filter_accessible(
        &w.ctx.db,
        Some(AccessUser {
            id: &alice,
            role: Role::Viewer,
        }),
        &ids,
    )
    .await
    .unwrap();
    assert_eq!(allowed.len(), ids.len(), "every hit is readable by the caller");

    // A tag with a hyphen is found by all of it and by its beginning, not only by the name.
    let tag = json!({ "value": "q4-2026" });
    let uri = format!("/api/v1/files/{public}/tags");
    send(&w, Method::POST, &uri, &other_cookie, Some(tag)).await;
    for q in ["%23q4-2026", "q4", "q4-20"] {
        let (_, hits) = get(&w, &format!("/api/v1/search?q={q}"), &cookie).await;
        assert_eq!(hits["results"][0]["id"], public, "{q}");
    }

    for address in ["/api/v1/search?q=&", "/api/files?view=search&"] {
        let (_, filtered) = get(&w, &format!("{address}uploaderId={other}"), &cookie).await;
        assert_eq!(filtered["results"].as_array().unwrap().len(), 1, "{address}");
    }
    w.hub.shutdown();
}

#[sqlx::test(migrations = "../../migrations")]
async fn audit_console_is_superadmin_only_and_filters(db: PgPool) {
    let w = world(db);
    let (root, root_cookie) = user(&w, "Root", "SUPERADMIN").await;
    let (_, admin_cookie) = user(&w, "Ada Admin", "ADMIN").await;
    let f = file(&w, Some(&root), "x.txt", "PRIVATE").await;
    for tag in ["one", "two", "three"] {
        send(
            &w,
            Method::POST,
            &format!("/api/v1/files/{f}/tags"),
            &root_cookie,
            Some(json!({ "value": tag })),
        )
        .await;
    }
    sqlx::query(r"INSERT INTO audit_log (id, action, metadata) VALUES ('auth-1', 'auth.sign_in', '{}')")
        .execute(&w.ctx.db)
        .await
        .unwrap();

    // The action list is cached under a global key on the shared Redis: start from the query.
    let _: () = w.ctx.redis.conn().del("audit:action-types").await.unwrap();
    assert_eq!(
        get(&w, "/api/v1/admin/audit", &admin_cookie).await.0,
        StatusCode::FORBIDDEN
    );
    let (status, page) = get(
        &w,
        "/api/v1/admin/audit?action=tag.add&limit=2&page=2&actorQuery=ROO",
        &root_cookie,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(page["total"], 3);
    assert_eq!(page["totalPages"], 2);
    assert_eq!(page["logs"].as_array().unwrap().len(), 1);
    assert_eq!(page["logs"][0]["actor"]["name"], "Root");
    assert_eq!(page["logs"][0]["targetType"], "file");
    assert_eq!(page["actionTypes"], json!(["auth.sign_in", "tag.add"]));
    let all = get(&w, "/api/v1/admin/audit?action=all", &root_cookie).await.1;
    assert_eq!(all["total"], 4);
    assert_eq!(
        get(&w, "/api/v1/admin/audit?startDate=garbage", &root_cookie)
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    let _: () = w.ctx.redis.conn().del("audit:action-types").await.unwrap();
    w.hub.shutdown();
}
