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

#[sqlx::test(migrations = "../../migrations")]
async fn folder_links_do_not_open_isolated_subfolders(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (member, member_cookie) = sign_in(&ctx, "VIEWER", None).await;
    folder(&ctx, "/team", &owner, false).await;
    folder(&ctx, "/team/board", &member, true).await;
    let (open, _) = file(&ctx, &owner, "/team", "open.txt", b"open-bytes").await;
    let (hidden, _) = file(&ctx, &member, "/team/board/deep", "hidden.txt", b"hidden-bytes").await;

    let link = |path: &'static str, cookie: String| {
        let app = app.clone();
        async move {
            let body = json!({ "kind": "FOLDER", "folderPath": path });
            let created = call(&app, "POST", "/api/v1/share-links", &cookie, &body).await;
            assert_eq!(created.status(), StatusCode::OK);
            let url = body_json(created).await["url"].as_str().unwrap().to_owned();
            url.rsplit('/').next().unwrap().to_owned()
        }
    };
    let token = link("/team", cookie).await;
    let view = body_json(get(&app, &format!("/api/v1/public/share/{token}"), "").await).await;
    let listing = &view["content"]["listing"];
    assert_eq!(listing["files"][0]["id"], json!(open), "{view}");
    assert_eq!(
        listing["folders"],
        json!([]),
        "the isolated folder is not even named"
    );
    let inside = body_json(
        get(
            &app,
            &format!("/api/v1/public/share/{token}?dir=board%2Fdeep"),
            "",
        )
        .await,
    )
    .await;
    assert!(!inside.to_string().contains("hidden.txt"), "{inside}");
    let direct = get(&app, &format!("/api/s/{token}?file={hidden}"), "").await;
    assert_eq!(direct.status(), StatusCode::NOT_FOUND);
    let zip = body_bytes(get(&app, &format!("/api/s/{token}/zip"), "").await).await;
    let zip = String::from_utf8_lossy(&zip).into_owned();
    assert!(zip.contains("open-bytes") && !zip.contains("hidden"));
    let zip = get(&app, &format!("/api/s/{token}/zip?dir=board"), "").await;
    assert_eq!(zip.status(), StatusCode::NOT_FOUND);

    // A member's own link on the isolated folder still works.
    let token = link("/team/board", member_cookie).await;
    let direct = get(&app, &format!("/api/s/{token}?file={hidden}"), "").await;
    assert_eq!(direct.status(), StatusCode::OK);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn parallel_uploads_cannot_exceed_the_quota(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", Some(10)).await;
    // Both bodies start only after both requests passed the check on the declared size.
    let barrier = Arc::new(Barrier::new(2));
    let upload = || {
        let barrier = Arc::clone(&barrier);
        let body = Body::from_stream(futures::stream::once(async move {
            barrier.wait().await;
            Ok::<_, std::io::Error>(Bytes::from_static(b"six by"))
        }));
        let request = request("POST", "/api/files/upload", Some(&cookie))
            .header("content-length", 6)
            .header("content-type", "text/plain")
            .header("x-display-name", "a.txt")
            .body(body)
            .unwrap();
        send(&app, request)
    };
    let (a, b) = tokio::join!(upload(), upload());
    let mut statuses = [a.status(), b.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::CREATED, StatusCode::BAD_REQUEST]);
    assert_eq!(object_keys(&ctx).await.len(), 1, "the refused body is removed");
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_one_time_code_works_once_under_concurrency(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    for _ in 0..20 {
        let link = test_id();
        let code = issue_share_otp(&ctx, &link).await.unwrap();
        let (a, b) = tokio::join!(
            verify_share_otp(&ctx, &link, &code),
            verify_share_otp(&ctx, &link, &code)
        );
        let accepted = [a.unwrap(), b.unwrap()]
            .into_iter()
            .filter(|c| *c == OtpCheck::Ok)
            .count();
        assert_eq!(accepted, 1);
    }
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn the_unlock_cookie_is_secure_on_an_https_origin(db: PgPool) {
    let ctx = ctx(db, &[("TRUSTED_ORIGINS", "https://cloud.example.com")]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (_, visitor) = sign_in(&ctx, "VIEWER", None).await;
    let (id, _) = file(&ctx, &owner, "/", "locked.txt", b"locked").await;
    exec(&ctx, "UPDATE file SET visibility = 'PUBLIC' WHERE id = $1", &id).await;
    let body = json!({ "password": "correct horse" });
    let uri = format!("/api/v1/files/{id}/password");
    assert_eq!(status(&app, "PUT", &uri, &cookie, &body).await, StatusCode::OK);

    for (host, secure) in [("cloud.example.com", true), ("localhost:3070", false)] {
        let unlock = request("POST", &format!("/api/v1/files/{id}/unlock"), Some(&visitor))
            .header("content-type", "application/json")
            .header("host", host)
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = send(&app, unlock).await;
        let set = response.headers()[header::SET_COOKIE].to_str().unwrap();
        assert_eq!(set.contains("; Secure"), secure, "{host}: {set}");
    }
    drop_bucket(&ctx).await;
}

/// What the locked detail page hides is not readable through its own routes either, until the
/// reader has entered the password; managers never need it.
#[sqlx::test(migrations = "../../migrations")]
async fn a_locked_file_hides_its_note_versions_and_access_list(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (reader, reader_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (id, _) = file(&ctx, &owner, "/", "locked.txt", b"locked").await;
    let grant = json!({ "targetUserId": reader, "role": "VIEWER" });
    let uri = format!("/api/v1/files/{id}/permissions");
    assert_eq!(status(&app, "POST", &uri, &cookie, &grant).await, StatusCode::OK);
    let uri = format!("/api/v1/files/{id}/note");
    let note = json!({ "body": "secret note" });
    assert_eq!(status(&app, "PUT", &uri, &cookie, &note).await, StatusCode::OK);

    let routes = [
        "note",
        "versions",
        "permissions",
        "group-permissions",
        "integrity",
    ];
    let read = async |cookie: &str| {
        let mut codes = Vec::new();
        for route in routes {
            codes.push(
                get(&app, &format!("/api/v1/files/{id}/{route}"), cookie)
                    .await
                    .status(),
            );
        }
        codes
    };
    assert_eq!(read(&reader_cookie).await, [StatusCode::OK; 5], "no password yet");

    let password = json!({ "password": "correct horse" });
    let uri = format!("/api/v1/files/{id}/password");
    assert_eq!(
        status(&app, "PUT", &uri, &cookie, &password).await,
        StatusCode::OK
    );
    assert_eq!(read(&reader_cookie).await, [StatusCode::FORBIDDEN; 5]);
    assert_eq!(
        read(&cookie).await,
        [StatusCode::OK; 5],
        "the owner manages the file"
    );

    let uri = format!("/api/v1/files/{id}/unlock");
    let unlocked = call(&app, "POST", &uri, &reader_cookie, &password).await;
    let set = unlocked.headers()[header::SET_COOKIE].to_str().unwrap();
    let with_unlock = format!("{reader_cookie}; {}", set.split(';').next().unwrap());
    assert_eq!(read(&with_unlock).await, [StatusCode::OK; 5]);

    // Lists and search show the lock to the reader only, until this browser has opened it.
    for (cookie, locked) in [(&cookie, false), (&reader_cookie, true), (&with_unlock, false)] {
        let list = body_json(get(&app, "/api/files?view=folder&folderPath=/", cookie).await).await;
        assert_eq!(list["buckets"][0]["files"][0]["locked"], locked);
        let found = body_json(get(&app, "/api/v1/search?q=locked", cookie).await).await;
        assert_eq!(found["results"][0]["locked"], locked);
    }
    drop_bucket(&ctx).await;
}

/// An editor changes nothing on a file whose password they have not entered: note, tags,
/// version restore (both routes) and content. With the password, and for the owner, all work.
#[sqlx::test(migrations = "../../migrations")]
async fn a_locked_file_refuses_changes_until_the_password_is_entered(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (editor, editor_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (id, key) = file(&ctx, &owner, "/", "locked.txt", b"locked").await;
    let grant = json!({ "targetUserId": editor, "role": "EDITOR" });
    let uri = format!("/api/v1/files/{id}/permissions");
    assert_eq!(status(&app, "POST", &uri, &cookie, &grant).await, StatusCode::OK);
    let password = json!({ "password": "correct horse" });
    let uri = format!("/api/v1/files/{id}/password");
    assert_eq!(
        status(&app, "PUT", &uri, &cookie, &password).await,
        StatusCode::OK
    );

    let change = async |cookie: &str| {
        let (first, _) = version(&ctx, &id, 101, b"first").await;
        let (second, _) = version(&ctx, &id, 102, b"second").await;
        let calls = [
            ("PUT", format!("/api/v1/files/{id}/note"), json!({ "body": "x" })),
            (
                "POST",
                format!("/api/v1/files/{id}/tags"),
                json!({ "value": "x" }),
            ),
            ("DELETE", format!("/api/v1/files/{id}/tags/x"), Value::Null),
            (
                "POST",
                format!("/api/v1/files/{id}/versions/{first}/restore"),
                Value::Null,
            ),
            ("POST", format!("/api/v1/versions/{second}/restore"), Value::Null),
        ];
        let mut codes = Vec::new();
        for (method, uri, body) in calls {
            codes.push(status(&app, method, &uri, cookie, &body).await);
        }
        let replace = request("PUT", &format!("/api/files/{id}/replace"), Some(cookie))
            .header("content-type", "text/plain")
            .header("content-length", 3)
            .body(Body::from("new"))
            .unwrap();
        codes.push(send(&app, replace).await.status());
        sqlx::query(r#"DELETE FROM file_version WHERE "fileId" = $1 AND version > 100"#)
            .bind(&id)
            .execute(&ctx.db)
            .await
            .unwrap();
        codes
    };
    assert_eq!(change(&editor_cookie).await, [StatusCode::FORBIDDEN; 6]);
    let unchanged: (String, i64, i64) = sqlx::query_as(
        r#"SELECT "objectKey", (SELECT count(*) FROM file_note), (SELECT count(*) FROM file_tag)
        FROM file WHERE id = $1"#,
    )
    .bind(&id)
    .fetch_one(&ctx.db)
    .await
    .unwrap();
    assert_eq!(unchanged, (key, 0, 0));

    let uri = format!("/api/v1/files/{id}/unlock");
    let unlocked = call(&app, "POST", &uri, &editor_cookie, &password).await;
    let set = unlocked.headers()[header::SET_COOKIE].to_str().unwrap();
    let with_unlock = format!("{editor_cookie}; {}", set.split(';').next().unwrap());
    assert_eq!(change(&with_unlock).await, [StatusCode::OK; 6]);
    assert_eq!(change(&cookie).await, [StatusCode::OK; 6]);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn promoting_needs_access_to_both_files_and_swaps_the_checksum(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (other, _) = sign_in(&ctx, "VIEWER", None).await;
    let (original, _) = file(&ctx, &owner, "/", "a.txt", b"original").await;
    let (derived, _) = file(&ctx, &owner, "/", "a.txt.gz", b"derived").await;
    sqlx::query(r#"UPDATE file SET "derivedFromId" = $2, "isReadOnly" = TRUE WHERE id = $1"#)
        .bind(&derived)
        .bind(&original)
        .execute(&ctx.db)
        .await
        .unwrap();
    let uri = format!("/api/v1/files/{derived}/promote-derivative");

    // The derivative now belongs to someone else: its content is not the caller's to take.
    sqlx::query(r#"UPDATE file SET "ownerId" = $2 WHERE id = $1"#)
        .bind(&derived)
        .bind(&other)
        .execute(&ctx.db)
        .await
        .unwrap();
    assert_eq!(
        status(&app, "POST", &uri, &cookie, &Value::Null).await,
        StatusCode::FORBIDDEN
    );
    let detail = body_json(get(&app, &format!("/api/v1/files/{original}"), &cookie).await).await;
    assert_eq!(detail["derivatives"], json!([]), "nor is its name shown");
    sqlx::query(r#"UPDATE file SET "ownerId" = $2 WHERE id = $1"#)
        .bind(&derived)
        .bind(&owner)
        .execute(&ctx.db)
        .await
        .unwrap();
    anticloud_core::access::invalidate(&ctx.redis, None, Some(&derived))
        .await
        .unwrap();

    exec(
        &ctx,
        r#"UPDATE file SET "isReadOnly" = TRUE WHERE id = $1"#,
        &original,
    )
    .await;
    assert_eq!(
        status(&app, "POST", &uri, &cookie, &Value::Null).await,
        StatusCode::LOCKED
    );
    exec(
        &ctx,
        r#"UPDATE file SET "isReadOnly" = FALSE WHERE id = $1"#,
        &original,
    )
    .await;

    assert_eq!(
        status(&app, "POST", &uri, &cookie, &Value::Null).await,
        StatusCode::OK
    );
    let sums: Vec<(String, String)> = sqlx::query_as("SELECT id, sha256 FROM file ORDER BY sha256")
        .fetch_all(&ctx.db)
        .await
        .unwrap();
    assert_eq!(
        sums,
        [
            (derived, "sha-a.txt".to_owned()),
            (original.clone(), "sha-a.txt.gz".to_owned())
        ]
    );
    let served = body_bytes(get(&app, &format!("/api/files/{original}"), &cookie).await).await;
    assert_eq!(served, b"derived");
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn cached_metadata_stops_at_the_expiry_time(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    let (id, _) = file(&ctx, &owner, "/", "brief.txt", b"brief").await;
    exec(
        &ctx,
        r#"UPDATE file SET "expiresAt" = (now() AT TIME ZONE 'UTC') + interval '2 seconds' WHERE id = $1"#,
        &id,
    )
    .await;
    let uri = format!("/api/v1/files/{id}");
    assert_eq!(get(&app, &uri, &cookie).await.status(), StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(2200)).await;
    assert_eq!(get(&app, &uri, &cookie).await.status(), StatusCode::NOT_FOUND);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn an_upload_never_lands_outside_the_folder_that_accepted_it(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (owner, cookie) = sign_in(&ctx, "VIEWER", None).await;
    folder(&ctx, "/vault", &owner, true).await;
    folder(&ctx, "/bin", &owner, true).await;

    // The folder goes away while the body is on its way: at the old path the file would have
    // lost the isolation it was uploaded under.
    for (path, uri, body) in [
        (
            "/vault",
            "/api/v1/folders/rename",
            json!({ "path": "/vault", "name": "safe" }),
        ),
        (
            "/bin",
            "/api/v1/folders/move",
            json!({ "path": "/bin", "newParentPath": "/safe" }),
        ),
    ] {
        let (inner, by) = (app.clone(), cookie.clone());
        let stream = Body::from_stream(futures::stream::once(async move {
            assert_eq!(status(&inner, "POST", uri, &by, &body).await, StatusCode::OK);
            Ok::<_, std::io::Error>(Bytes::from_static(b"secret"))
        }));
        let upload = request("POST", "/api/files/upload", Some(&cookie))
            .header("content-length", 6)
            .header("content-type", "text/plain")
            .header("x-display-name", "a.txt")
            .header("x-folder-path", path)
            .header("x-visibility", "PUBLIC")
            .body(stream)
            .unwrap();
        assert_eq!(send(&app, upload).await.status(), StatusCode::CONFLICT, "{path}");
    }
    assert!(
        object_keys(&ctx).await.is_empty(),
        "the refused bodies are removed"
    );
    drop_bucket(&ctx).await;
}
