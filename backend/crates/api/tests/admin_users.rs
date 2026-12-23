//! R8.1 / R8.2 through the full `app()`: admins create, disable, reset, re-role, re-quota and
//! delete accounts against a stub auth bridge that records every call and can be taken down;
//! user search exposes no email. Real Better-Auth sign-in is the end-to-end check in the
//! W4-A hand-over note.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::too_many_lines,
    reason = "test code"
)]

mod common;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use common::{ctx, drop_bucket, request, send, sign_in};
use serde_json::{Value, json};
use sqlx::PgPool;

/// The Next.js auth bridge stand-in: records `(op, userId or password)`, answers like Next.js,
/// or `503` for everything while `down` is set.
#[derive(Default)]
struct Bridge {
    calls: Mutex<Vec<(String, String)>>,
    down: AtomicBool,
}

impl Bridge {
    fn calls(&self, op: &str) -> Vec<String> {
        let calls = self.calls.lock().unwrap();
        calls
            .iter()
            .filter(|(o, _)| o == op)
            .map(|(_, v)| v.clone())
            .collect()
    }
}

async fn bridge_stub() -> (Arc<Bridge>, String) {
    let bridge = Arc::new(Bridge::default());
    let op = |name: &'static str| {
        let bridge = bridge.clone();
        post(move |Json(body): Json<Value>| async move {
            if bridge.down.load(Ordering::SeqCst) {
                return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
            }
            let arg = body.get("userId").or_else(|| body.get("password")).unwrap();
            let arg = arg.as_str().unwrap().to_owned();
            bridge.calls.lock().unwrap().push((name.to_owned(), arg.clone()));
            match name {
                "hash-password" => (StatusCode::OK, Json(json!({ "hash": format!("hashed:{arg}") }))),
                _ => (StatusCode::OK, Json(json!({ "ok": true }))),
            }
        })
    };
    let router = Router::new()
        .route("/api/internal/auth/hash-password", op("hash-password"))
        .route("/api/internal/auth/refresh-sessions", op("refresh-sessions"))
        .route("/api/internal/auth/revoke-sessions", op("revoke-sessions"));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    (bridge, format!("http://{addr}"))
}

async fn call(
    app: &Router,
    method: &str,
    uri: &str,
    cookie: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let builder = request(method, uri, Some(cookie));
    let request = match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string())),
        None => builder.body(Body::empty()),
    }
    .unwrap();
    let response = send(app, request).await;
    let status = response.status();
    let bytes = common::body_bytes(response).await;
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

async fn user_row(
    db: &PgPool,
    id: &str,
) -> Option<(String, String, Option<chrono::NaiveDateTime>, Option<i64>)> {
    sqlx::query_as(r#"SELECT email, role::text, "disabledAt", "storageQuota" FROM "user" WHERE id = $1"#)
        .bind(id)
        .fetch_optional(db)
        .await
        .unwrap()
}

async fn credential(db: &PgPool, id: &str) -> Option<String> {
    sqlx::query_scalar(r#"SELECT password FROM account WHERE "userId" = $1 AND "providerId" = 'credential'"#)
        .bind(id)
        .fetch_optional(db)
        .await
        .unwrap()
}

/// Pages cover every account once, newest first, although two share a creation time; usage adds
/// trashed files and versions; the search spans name, email and username.
#[sqlx::test(migrations = "../../migrations")]
async fn the_user_list_is_paged_and_searchable(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (admin, cookie) = sign_in(&ctx, "ADMIN", None).await;
    let (older, _) = sign_in(&ctx, "VIEWER", None).await;
    let (tied, _) = sign_in(&ctx, "VIEWER", None).await;
    sqlx::query(
        r#"UPDATE "user" SET "createdAt" = CASE WHEN id = $1 THEN '2026-02-01'::timestamp
            ELSE '2026-01-01'::timestamp END"#,
    )
    .bind(&admin)
    .execute(&ctx.db)
    .await
    .unwrap();
    sqlx::query(r#"UPDATE "user" SET username = 'zed_50%', name = 'Zoe Quill' WHERE id = $1"#)
        .bind(&older)
        .execute(&ctx.db)
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "objectKey", "mimeType", size, "deletedAt", "updatedAt")
        VALUES ('f1', $1, 'a', 'k1', 'text/plain', 40, NULL, now()), ('f2', $1, 'b', 'k2', 'text/plain', 2, now(), now())"#,
    )
    .bind(&older)
    .execute(&ctx.db)
    .await
    .unwrap();

    let (mut seen, mut uri) = (Vec::new(), "/api/v1/admin/users?limit=1".to_owned());
    for _ in 0..3 {
        let (status, body) = call(&app, "GET", &uri, &cookie, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["users"].as_array().unwrap().len(), 1);
        seen.push(body["users"][0]["id"].as_str().unwrap().to_owned());
        let Some(cursor) = body["nextCursor"].as_str() else {
            uri.clear();
            break;
        };
        uri = format!("/api/v1/admin/users?limit=1&cursor={cursor}");
    }
    assert!(uri.is_empty(), "the last page has no cursor");
    let mut expected = [older.clone(), tied];
    expected.sort_unstable_by(|a, b| b.cmp(a));
    assert_eq!(seen, [admin, expected[0].clone(), expected[1].clone()]);

    for q in ["ZOE", "zed_50%25"] {
        let (_, body) = call(&app, "GET", &format!("/api/v1/admin/users?q={q}"), &cookie, None).await;
        assert_eq!(body["users"].as_array().unwrap().len(), 1, "{q}");
        assert_eq!(body["users"][0]["id"], older.as_str());
        assert_eq!(body["users"][0]["storageUsed"], "42");
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn admins_run_the_account_lifecycle_through_the_bridge(db: PgPool) {
    let (bridge, url) = bridge_stub().await;
    let ctx = ctx(db, &[("WEB_INTERNAL_URL", url.as_str())]).await;
    let app = anticloud_api::app(ctx.clone());
    let (admin, admin_cookie) = sign_in(&ctx, "ADMIN", None).await;
    let (superadmin, super_cookie) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (_, viewer_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let users = "/api/v1/admin/users";
    let tag = common::test_id();

    let (status, body) = call(&app, "GET", users, &viewer_cookie, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");

    let invalid = json!({ "name": "  ", "email": "nope", "password": "short" });
    let (status, body) = call(&app, "POST", users, &admin_cookie, Some(invalid)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        body["message"],
        "Name is required; Enter a valid email; Password must be at least 12 characters"
    );

    let email = format!("New.{tag}@Example.com");
    let new_user = json!({ "name": " New Person ", "email": email, "username": format!("U{}", &tag[..8]),
        "password": "correct horse battery" });
    let (status, body) = call(&app, "POST", users, &admin_cookie, Some(new_user.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let created = body["userId"].as_str().unwrap().to_owned();
    let (stored_email, role, ..) = user_row(&ctx.db, &created).await.unwrap();
    assert_eq!((stored_email, role.as_str()), (email.to_lowercase(), "VIEWER"));
    assert_eq!(
        credential(&ctx.db, &created).await.unwrap(),
        "hashed:correct horse battery"
    );

    let (status, body) = call(&app, "POST", users, &admin_cookie, Some(new_user)).await;
    assert_eq!(
        (status, body["message"].as_str()),
        (StatusCode::CONFLICT, Some("Email is already in use"))
    );
    let promote = json!({ "name": "X", "email": format!("x.{tag}@example.com"), "password": "correct horse battery",
        "role": "SUPERADMIN" });
    let (status, _) = call(&app, "POST", users, &admin_cookie, Some(promote)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // A bridge outage before the transaction writes nothing.
    bridge.down.store(true, Ordering::SeqCst);
    let outage =
        json!({ "name": "Y", "email": format!("y.{tag}@example.com"), "password": "correct horse battery" });
    let (status, _) = call(&app, "POST", users, &admin_cookie, Some(outage)).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    let count: i64 = sqlx::query_scalar(r#"SELECT count(*) FROM "user" WHERE email = $1"#)
        .bind(format!("y.{tag}@example.com"))
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(count, 0);

    // Disable commits first; a failed revocation is a 500 that says what to retry.
    let disabled = format!("{users}/{created}/disabled");
    let (status, body) = call(
        &app,
        "PUT",
        &disabled,
        &admin_cookie,
        Some(json!({ "disabled": true, "reason": " left " })),
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        body["message"],
        "Account disabled; sessions not yet revoked, retry"
    );
    assert!(user_row(&ctx.db, &created).await.unwrap().2.is_some());
    bridge.down.store(false, Ordering::SeqCst);
    let (status, body) = call(
        &app,
        "PUT",
        &disabled,
        &admin_cookie,
        Some(json!({ "disabled": true })),
    )
    .await;
    assert_eq!(
        (status, &body),
        (StatusCode::OK, &json!({ "userId": created, "disabled": true }))
    );
    assert_eq!(bridge.calls("revoke-sessions"), std::slice::from_ref(&created));
    let (status, _) = call(
        &app,
        "PUT",
        &disabled,
        &admin_cookie,
        Some(json!({ "disabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(user_row(&ctx.db, &created).await.unwrap().2.is_none());
    assert_eq!(bridge.calls("refresh-sessions"), std::slice::from_ref(&created));

    let own = format!("{users}/{admin}/disabled");
    let (status, body) = call(
        &app,
        "PUT",
        &own,
        &admin_cookie,
        Some(json!({ "disabled": true })),
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (
            StatusCode::BAD_REQUEST,
            Some("You cannot do this to your own account")
        )
    );
    let on_super = format!("{users}/{superadmin}/disabled");
    let (status, body) = call(
        &app,
        "PUT",
        &on_super,
        &admin_cookie,
        Some(json!({ "disabled": true })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        body["message"],
        "Only a superadmin can manage a superadmin account"
    );

    let password = format!("{users}/{created}/password");
    let (status, _) = call(
        &app,
        "POST",
        &password,
        &admin_cookie,
        Some(json!({ "password": "another long secret" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        credential(&ctx.db, &created).await.unwrap(),
        "hashed:another long secret"
    );
    assert_eq!(bridge.calls("revoke-sessions").len(), 2);

    let (status, _) = call(
        &app,
        "POST",
        &format!("{users}/{created}/sign-out"),
        &super_cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bridge.calls("revoke-sessions").len(), 3);

    let (status, body) = call(&app, "GET", users, &admin_cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    let row = body["users"]
        .as_array()
        .unwrap()
        .iter()
        .find(|u| u["id"] == created.as_str())
        .unwrap();
    assert_eq!(row["storageUsed"], "0");
    assert_eq!(row["storageQuotaSetting"], Value::Null);
    assert_eq!(row["twoFactorEnabled"], false);

    let mut audits: Vec<String> =
        sqlx::query_scalar(r#"SELECT action FROM audit_log WHERE "targetId" = $1 ORDER BY "createdAt""#)
            .bind(&created)
            .fetch_all(&ctx.db)
            .await
            .unwrap();
    audits.sort_unstable();
    let mut expected = [
        "user.create",
        "user.disable",
        "user.disable",
        "user.enable",
        "user.reset_password",
        "user.revoke_sessions",
    ];
    expected.sort_unstable();
    assert_eq!(audits, expected);
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn roles_quotas_and_search_follow_the_superadmin_rules(db: PgPool) {
    let (bridge, url) = bridge_stub().await;
    let ctx = ctx(db, &[("WEB_INTERNAL_URL", url.as_str())]).await;
    let app = anticloud_api::app(ctx.clone());
    let (admin, admin_cookie) = sign_in(&ctx, "ADMIN", None).await;
    let (superadmin, super_cookie) = sign_in(&ctx, "SUPERADMIN", None).await;
    let (viewer, viewer_cookie) = sign_in(&ctx, "VIEWER", None).await;
    let users = "/api/v1/admin/users";

    let role = |id: &str| format!("{users}/{id}/role");
    let (status, body) = call(
        &app,
        "PUT",
        &role(&viewer),
        &admin_cookie,
        Some(json!({ "newRole": "SUPERADMIN" })),
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (
            StatusCode::FORBIDDEN,
            Some("Only superadmin can grant superadmin role")
        )
    );
    let (status, body) = call(
        &app,
        "PUT",
        &role(&superadmin),
        &admin_cookie,
        Some(json!({ "newRole": "VIEWER" })),
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (
            StatusCode::FORBIDDEN,
            Some("Only superadmin can modify a superadmin")
        )
    );
    let (status, body) = call(
        &app,
        "PUT",
        &role(&admin),
        &admin_cookie,
        Some(json!({ "newRole": "VIEWER" })),
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (StatusCode::FORBIDDEN, Some("You cannot change your own role"))
    );
    let (status, _) = call(
        &app,
        "PUT",
        &role(&viewer),
        &admin_cookie,
        Some(json!({ "newRole": "EDITOR" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, body) = call(
        &app,
        "PUT",
        &role(&viewer),
        &super_cookie,
        Some(json!({ "newRole": "ADMIN" })),
    )
    .await;
    assert_eq!((status, &body), (StatusCode::OK, &json!({ "success": true })));
    assert_eq!(user_row(&ctx.db, &viewer).await.unwrap().1, "ADMIN");
    assert_eq!(bridge.calls("refresh-sessions"), std::slice::from_ref(&viewer));

    let quota = |id: &str| format!("{users}/{id}/quota");
    let (status, body) = call(
        &app,
        "PUT",
        &quota(&superadmin),
        &admin_cookie,
        Some(json!({ "quotaMb": 5 })),
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (
            StatusCode::FORBIDDEN,
            Some("Only a superadmin can change a superadmin's quota")
        )
    );
    let (status, body) = call(
        &app,
        "PUT",
        &quota(&viewer),
        &admin_cookie,
        Some(json!({ "quotaMb": 1.5 })),
    )
    .await;
    assert_eq!(
        body["message"], "Invalid input: expected int, received number",
        "{status}"
    );
    let (status, body) = call(
        &app,
        "PUT",
        &quota(&viewer),
        &admin_cookie,
        Some(json!({ "quotaMb": -1 })),
    )
    .await;
    assert_eq!(
        body["message"], "Too small: expected number to be >=0",
        "{status}"
    );
    let (status, _) = call(
        &app,
        "PUT",
        &quota(&viewer),
        &admin_cookie,
        Some(json!({ "quotaMb": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(user_row(&ctx.db, &viewer).await.unwrap().3, Some(5 * 1024 * 1024));
    let (status, _) = call(
        &app,
        "PUT",
        &quota("missing"),
        &admin_cookie,
        Some(json!({ "quotaMb": null })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let search = |q: &str| format!("/api/v1/users/search?q={q}");
    let (status, body) = call(&app, "GET", &search("Test%20Us"), &viewer_cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    let hits = body.as_array().unwrap();
    assert!(hits.iter().any(|h| h["id"] == admin.as_str()), "{body}");
    for hit in hits {
        let mut keys: Vec<&str> = hit.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["id", "image", "name", "username"]);
    }
    let (_, body) = call(&app, "GET", &search("%20T%20"), &viewer_cookie, None).await;
    assert_eq!(body, json!([]));
    let (_, body) = call(&app, "GET", &search("%25%25"), &viewer_cookie, None).await;
    assert_eq!(body, json!([]), "LIKE wildcards are literal");
    drop_bucket(&ctx).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn delete_transfers_ownership_then_revokes(db: PgPool) {
    let (bridge, url) = bridge_stub().await;
    let ctx = ctx(db, &[("WEB_INTERNAL_URL", url.as_str())]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, admin_cookie) = sign_in(&ctx, "ADMIN", None).await;
    let (leaver, _) = sign_in(&ctx, "VIEWER", None).await;
    let (heir, _) = sign_in(&ctx, "VIEWER", None).await;

    let file = anticloud_core::ids::new_uuid();
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size, "updatedAt")
           VALUES ($1, $2, 'plan.pdf', '/', $1, 'application/pdf', 5, now())"#,
    )
    .bind(&file)
    .bind(&leaver)
    .execute(&ctx.db)
    .await
    .unwrap();
    sqlx::query(r#"INSERT INTO folder (id, path, name, "ownerId", "updatedAt") VALUES ($1, '/plans', 'plans', $2, now())"#)
        .bind(anticloud_core::ids::new_cuid())
        .bind(&leaver)
        .execute(&ctx.db)
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO file_permission (id, "fileId", "userId", role, "updatedAt") VALUES ($1, $2, $3, 'VIEWER', now())"#,
    )
    .bind(anticloud_core::ids::new_cuid())
    .bind(&file)
    .bind(&heir)
    .execute(&ctx.db)
    .await
    .unwrap();

    let target = format!("/api/v1/admin/users/{leaver}");
    let (status, body) = call(
        &app,
        "DELETE",
        &format!("{target}?transferToUserId={leaver}"),
        &admin_cookie,
        None,
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (StatusCode::BAD_REQUEST, Some("Choose a different user"))
    );
    let (status, body) = call(
        &app,
        "DELETE",
        &format!("{target}?transferToUserId=nobody"),
        &admin_cookie,
        None,
    )
    .await;
    assert_eq!(
        (status, body["message"].as_str()),
        (StatusCode::NOT_FOUND, Some("Transfer recipient not found"))
    );

    // Revocation fails after the commit: the delete stands and sign-out finishes the job.
    bridge.down.store(true, Ordering::SeqCst);
    let (status, body) = call(
        &app,
        "DELETE",
        &format!("{target}?transferToUserId={heir}"),
        &admin_cookie,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        body["message"],
        "Account deleted; sessions not yet revoked, sign the user out"
    );
    assert!(user_row(&ctx.db, &leaver).await.is_none());
    bridge.down.store(false, Ordering::SeqCst);
    let (status, _) = call(&app, "POST", &format!("{target}/sign-out"), &admin_cookie, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(bridge.calls("revoke-sessions"), std::slice::from_ref(&leaver));

    let owner: Option<String> = sqlx::query_scalar(r#"SELECT "ownerId" FROM file WHERE id = $1"#)
        .bind(&file)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(owner.as_deref(), Some(heir.as_str()));
    let folder_owner: Option<String> =
        sqlx::query_scalar(r#"SELECT "ownerId" FROM folder WHERE path = '/plans'"#)
            .fetch_one(&ctx.db)
            .await
            .unwrap();
    assert_eq!(folder_owner.as_deref(), Some(heir.as_str()));
    let grants: i64 = sqlx::query_scalar(r#"SELECT count(*) FROM file_permission WHERE "userId" = $1"#)
        .bind(&heir)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(grants, 0, "the heir's grant on a file it now owns is redundant");
    let metadata: Value = sqlx::query_scalar(r"SELECT metadata FROM audit_log WHERE action = 'user.delete'")
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(metadata["filesTransferred"], 1);
    assert_eq!(metadata["foldersTransferred"], 1);
    drop_bucket(&ctx).await;
}
