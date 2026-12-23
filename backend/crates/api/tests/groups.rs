//! R7.2 group routes through `anticloud_api::app` (edge middleware included) on a fresh
//! `#[sqlx::test]` database and the dev Redis. Sessions are Better-Auth records stored under
//! random `session:<token>` keys and removed at the end, with the perm keys of every test id.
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
        (
            "BETTER_AUTH_SECRET",
            "test-better-auth-secret-0123456789abcdef".to_owned(),
        ),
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

/// `backend/fixtures/session.json`: a real Better-Auth session record.
#[derive(serde::Deserialize)]
struct Fixture {
    record: String,
}

/// The test app plus the signed-in users it created, for cleanup.
struct Harness {
    ctx: Ctx,
    app: Router,
    tokens: Vec<String>,
    ids: Vec<String>,
}

/// A signed-in user: the row id and the session cookie.
struct Caller {
    id: String,
    cookie: String,
}

impl Harness {
    fn new(db: PgPool) -> Self {
        let ctx = ctx(db);
        Self {
            app: anticloud_api::app(ctx.clone()),
            ctx,
            tokens: Vec::new(),
            ids: Vec::new(),
        }
    }

    /// Insert a user with `role` and store a live Better-Auth session for it.
    async fn user(&mut self, role: &str) -> Caller {
        let id = new_cuid();
        sqlx::query(r#"INSERT INTO "user" (id, name, email, role) VALUES ($1, $2, $3, $4::"Role")"#)
            .bind(&id)
            .bind(format!("User {id}"))
            .bind(format!("{id}@example.test"))
            .bind(role)
            .execute(&self.ctx.db)
            .await
            .unwrap();

        let fixture: Fixture = serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap();
        let mut record: Value = serde_json::from_str(&fixture.record).unwrap();
        let expires = chrono::Utc::now() + chrono::Duration::hours(1);
        record["session"]["expiresAt"] = expires
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            .into();
        record["user"]["id"] = id.clone().into();
        record["user"]["name"] = format!("User {id}").into();
        record["user"]["role"] = role.into();

        let token = uuid::Uuid::new_v4().simple().to_string();
        let () = self
            .ctx
            .redis
            .conn()
            .set_ex(format!("session:{token}"), record.to_string(), 120)
            .await
            .unwrap();
        let cookie = format!(
            "{SESSION_COOKIE}={}",
            sign_session_cookie(&token, &self.ctx.config.better_auth_secret)
        );
        self.tokens.push(token);
        self.ids.push(id.clone());
        Caller { id, cookie }
    }

    async fn file(&mut self, owner: &Caller) -> String {
        let id = new_uuid();
        sqlx::query(
            r#"INSERT INTO "file" (id, "displayName", "objectKey", "mimeType", size, "ownerId")
            VALUES ($1, 'plan.txt', $1, 'text/plain', 1, $2)"#,
        )
        .bind(&id)
        .bind(&owner.id)
        .execute(&self.ctx.db)
        .await
        .unwrap();
        self.ids.push(id.clone());
        id
    }

    /// Send `method path` as `caller` (`None` = no session) with an optional JSON body.
    async fn send(
        &self,
        caller: Option<&Caller>,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("origin", ORIGIN);
        if let Some(caller) = caller {
            request = request.header("cookie", &caller.cookie);
        }
        let request = match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => request.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        };
        (status, value)
    }

    async fn cleanup(self) {
        let mut conn = self.ctx.redis.conn();
        for token in &self.tokens {
            let _: i64 = conn.del(format!("session:{token}")).await.unwrap();
        }
        for id in &self.ids {
            let keys: Vec<String> = conn.keys(format!("perm:*{id}*")).await.unwrap();
            if !keys.is_empty() {
                let _: i64 = conn.del(keys).await.unwrap();
            }
        }
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_group_manager_can_add_members_but_not_delete_the_group(db: PgPool) {
    let mut h = Harness::new(db);
    let admin = h.user("ADMIN").await;
    let manager = h.user("VIEWER").await;
    let member = h.user("VIEWER").await;

    let (status, body) = h
        .send(
            Some(&admin),
            Method::POST,
            "/api/v1/groups",
            Some(json!({ "name": " Design ", "description": "Brand work" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let group = body["groupId"].as_str().unwrap().to_owned();
    let members = format!("/api/v1/groups/{group}/members");

    let (status, _) = h
        .send(
            Some(&admin),
            Method::POST,
            &members,
            Some(json!({ "userId": manager.id })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = h
        .send(
            Some(&admin),
            Method::PUT,
            &format!("{members}/{}/manager", manager.id),
            Some(json!({ "isManager": true })),
        )
        .await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "groupId": group })));

    let (status, _) = h
        .send(
            Some(&manager),
            Method::POST,
            &members,
            Some(json!({ "userId": member.id })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = h
        .send(
            Some(&manager),
            Method::DELETE,
            &format!("/api/v1/groups/{group}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        body,
        json!({ "code": "FORBIDDEN", "message": "Only administrators can delete groups" })
    );
    let (status, _) = h
        .send(
            Some(&member),
            Method::POST,
            &members,
            Some(json!({ "userId": member.id })),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, body) = h
        .send(
            Some(&member),
            Method::GET,
            &format!("/api/v1/groups/{group}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["name"], "Design");
    assert_eq!(body["description"], "Brand work");
    assert_eq!(body["memberCount"], 2);
    assert_eq!(
        (body["isMember"].clone(), body["isManager"].clone()),
        (json!(true), json!(false))
    );
    assert_eq!(body["canManage"], false);
    assert_eq!(body["members"][0]["userId"], manager.id.as_str());
    assert_eq!(body["members"][0]["isManager"], true);
    assert!(body["members"][1]["joinedAt"].as_str().unwrap().ends_with('Z'));

    let (status, body) = h.send(Some(&manager), Method::GET, "/api/v1/groups", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({
            "groups": [{
                "id": group, "name": "Design", "description": "Brand work",
                "memberCount": 2, "isMember": true, "isManager": true
            }],
            "nextCursor": null
        })
    );

    let (status, _) = h
        .send(
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/groups/{group}"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    h.cleanup().await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn removing_a_member_revokes_group_access_on_the_next_request(db: PgPool) {
    let mut h = Harness::new(db);
    let admin = h.user("ADMIN").await;
    let owner = h.user("VIEWER").await;
    let member = h.user("VIEWER").await;
    let file = h.file(&owner).await;

    let (_, body) = h
        .send(
            Some(&admin),
            Method::POST,
            "/api/v1/groups",
            Some(json!({ "name": "Readers" })),
        )
        .await;
    let group = body["groupId"].as_str().unwrap().to_owned();
    h.send(
        Some(&admin),
        Method::POST,
        &format!("/api/v1/groups/{group}/members"),
        Some(json!({ "userId": member.id })),
    )
    .await;

    let grants = format!("/api/v1/files/{file}/group-permissions");
    let (status, body) = h
        .send(
            Some(&member),
            Method::POST,
            &grants,
            Some(json!({ "groupId": group, "role": "VIEWER" })),
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    let (status, body) = h
        .send(
            Some(&owner),
            Method::POST,
            &grants,
            Some(json!({ "groupId": group, "role": "VIEWER", "expiresAt": null })),
        )
        .await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "success": true })));

    // The member reads the file's grants through the group (this also warms the cache).
    let (status, body) = h.send(Some(&member), Method::GET, &grants, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body[0]["groupId"], group.as_str());
    assert_eq!(body[0]["groupName"], "Readers");
    assert_eq!(body[0]["memberCount"], 1);
    assert_eq!(body[0]["role"], "VIEWER");
    assert_eq!(body[0]["expiresAt"], Value::Null);
    assert_eq!(body[0]["grantedBy"], format!("User {}", owner.id));

    let (status, _) = h
        .send(
            Some(&admin),
            Method::DELETE,
            &format!("/api/v1/groups/{group}/members/{}", member.id),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = h.send(Some(&member), Method::GET, &grants, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "group-derived access is gone");

    let (status, body) = h
        .send(Some(&owner), Method::DELETE, &format!("{grants}/{group}"), None)
        .await;
    assert_eq!((status, body), (StatusCode::OK, json!({ "success": true })));
    let (_, body) = h.send(Some(&owner), Method::GET, &grants, None).await;
    assert_eq!(body, json!([]));
    h.cleanup().await;
}

/// The cursor walks every group once in name order, the search spans pages, and its wildcards
/// are literal.
#[sqlx::test(migrations = "../../migrations")]
async fn the_group_list_is_paged_and_searchable(db: PgPool) {
    let mut h = Harness::new(db);
    let admin = h.user("ADMIN").await;
    for name in ["Delta & Co", "Alpha", "100% Remote", "Charlie", "Bravo"] {
        let body = Some(json!({ "name": name }));
        let (status, _) = h.send(Some(&admin), Method::POST, "/api/v1/groups", body).await;
        assert_eq!(status, StatusCode::CREATED);
    }

    let (mut names, mut uri) = (Vec::new(), "/api/v1/groups?limit=2".to_owned());
    for _ in 0..3 {
        let (status, body) = h.send(Some(&admin), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        for group in body["groups"].as_array().unwrap() {
            names.push(group["name"].as_str().unwrap().to_owned());
        }
        let Some(cursor) = body["nextCursor"].as_str() else {
            uri.clear();
            break;
        };
        uri = format!("/api/v1/groups?limit=2&cursor={}", cursor.replace(' ', "%20"));
    }
    assert!(uri.is_empty(), "the last page has no cursor");
    assert_eq!(names, ["100% Remote", "Alpha", "Bravo", "Charlie", "Delta & Co"]);

    for (q, expected) in [
        ("%20ALPH%20", 1),
        ("%25", 1),
        ("nothing", 0),
        ("%20", 5),
        ("a%00lpha", 1),
    ] {
        let uri = format!("/api/v1/groups?q={q}");
        let (status, body) = h.send(Some(&admin), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{q}: {body}");
        assert_eq!(body["groups"].as_array().unwrap().len(), expected, "{q}");
    }
    for query in ["limit=0", "limit=101", "limit=x"] {
        let uri = format!("/api/v1/groups?{query}");
        let (status, _) = h.send(Some(&admin), Method::GET, &uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}");
    }
    h.cleanup().await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn inputs_are_validated_and_sessions_required(db: PgPool) {
    let mut h = Harness::new(db);
    let admin = h.user("ADMIN").await;
    let file = h.file(&admin).await;

    let (status, _) = h.send(None, Method::GET, "/api/v1/groups", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, body) = h
        .send(
            Some(&admin),
            Method::POST,
            "/api/v1/groups",
            Some(json!({ "name": " x " })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["message"], "Group name must be at least 2 characters");

    let (_, body) = h
        .send(
            Some(&admin),
            Method::POST,
            "/api/v1/groups",
            Some(json!({ "name": "Ops" })),
        )
        .await;
    let group = body["groupId"].as_str().unwrap().to_owned();
    let (status, body) = h
        .send(
            Some(&admin),
            Method::POST,
            "/api/v1/groups",
            Some(json!({ "name": "Ops" })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["message"], "A group with this name already exists");

    let grants = format!("/api/v1/files/{file}/group-permissions");
    let (status, body) = h
        .send(
            Some(&admin),
            Method::POST,
            &grants,
            Some(json!({ "groupId": group, "role": "SUPERADMIN" })),
        )
        .await;
    assert_eq!(
        (status, body["message"].clone()),
        (StatusCode::BAD_REQUEST, json!("Invalid request body"))
    );
    let (status, body) = h
        .send(
            Some(&admin),
            Method::POST,
            &grants,
            Some(json!({ "groupId": group, "role": "EDITOR", "expiresAt": "2000-01-01T00:00:00.000Z" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["message"], "Expiry must be in the future");

    let (status, body) = h
        .send(Some(&admin), Method::GET, "/api/v1/groups/missing", None)
        .await;
    assert_eq!(
        (status, body["message"].clone()),
        (StatusCode::NOT_FOUND, json!("Group not found"))
    );
    h.cleanup().await;
}
