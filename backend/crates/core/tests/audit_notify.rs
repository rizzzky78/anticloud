//! Integration tests for the audit write path (R6.1), `notify` and the realtime hub (R6.2),
//! against the dev services of `backend/docker-compose.dev.yml` (`DATABASE_URL`,
//! `TEST_REDIS_URL`). Every user id is a fresh cuid, so the shared Redis server sees channels
//! no other test or session uses.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::time::Duration;

use anticloud_core::audit::{self, AuditAction, AuditEntry, AuditTarget};
use anticloud_core::ids::{new_cuid, new_uuid};
use anticloud_core::notify::{self, NotificationKind, NotifyInput, channel, encode_payload};
use anticloud_core::realtime::{PER_USER_CAPACITY, RealtimeHub};
use anticloud_core::redis::RedisHandle;
use futures::StreamExt;
use serde_json::{Value, json};
use sqlx::{PgPool, Row};

const WAIT: Duration = Duration::from_secs(10);

fn redis_url() -> String {
    std::env::var("TEST_REDIS_URL")
        .unwrap_or_else(|_| panic!("TEST_REDIS_URL must be set; run tests in the cargo toolbox (§8)"))
}

fn redis() -> RedisHandle {
    RedisHandle::connect(&redis_url().into()).unwrap()
}

async fn insert_user(db: &PgPool) -> String {
    let id = new_cuid();
    sqlx::query(r#"INSERT INTO "user" (id, name, email) VALUES ($1, $2, $3)"#)
        .bind(&id)
        .bind("Test User")
        .bind(format!("{id}@example.test"))
        .execute(db)
        .await
        .unwrap();
    id
}

async fn insert_file(db: &PgPool, owner_id: &str, display_name: &str) -> String {
    let id = new_uuid();
    sqlx::query(
        r#"INSERT INTO "file" (id, "displayName", "objectKey", "mimeType", size, "ownerId")
           VALUES ($1, $2, $3, 'text/plain', 1, $4)"#,
    )
    .bind(&id)
    .bind(display_name)
    .bind(format!("test/{id}"))
    .bind(owner_id)
    .execute(db)
    .await
    .unwrap();
    id
}

async fn publish(redis: &RedisHandle, channel: &str, payload: &str) {
    let _: i64 = ::redis::cmd("PUBLISH")
        .arg(channel)
        .arg(payload)
        .query_async(&mut redis.conn())
        .await
        .unwrap();
}

/// Wait until `check` holds, polling every 20 ms, for at most [`WAIT`].
async fn eventually(what: &str, mut check: impl FnMut() -> bool) {
    tokio::time::timeout(WAIT, async {
        while !check() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for: {what}"));
}

async fn connected_hub(redis: &RedisHandle) -> RealtimeHub {
    let hub = RealtimeHub::start(redis);
    eventually("hub connected", || hub.is_connected()).await;
    hub
}

#[sqlx::test(migrations = "../../migrations")]
async fn audit_rows_match_the_ts_shape(db: PgPool) {
    let actor = insert_user(&db).await;
    let id = audit::try_record(
        &db,
        &AuditEntry::new(AuditAction::FileRename)
            .actor(&actor)
            .target(AuditTarget::File, "file-1")
            .ip("10.1.2.3")
            .metadata(json!({ "oldName": "a.txt", "newName": "b.txt" })),
    )
    .await
    .unwrap();
    let row = sqlx::query(
        r#"SELECT "actorId", action, "targetType", "targetId", ip, metadata FROM audit_log WHERE id = $1"#,
    )
    .bind(&id)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!(
        row.get::<Option<String>, _>("actorId").as_deref(),
        Some(actor.as_str())
    );
    assert_eq!(row.get::<String, _>("action"), "file.rename");
    assert_eq!(
        row.get::<Option<String>, _>("targetType").as_deref(),
        Some("file")
    );
    assert_eq!(
        row.get::<Option<String>, _>("targetId").as_deref(),
        Some("file-1")
    );
    assert_eq!(row.get::<Option<String>, _>("ip").as_deref(), Some("10.1.2.3"));
    assert_eq!(
        row.get::<Value, _>("metadata"),
        json!({ "oldName": "a.txt", "newName": "b.txt" })
    );

    // A system entry: no actor, unknown IP, no metadata.
    audit::record(
        &db,
        AuditEntry::new(AuditAction::FileScanInfected)
            .target(AuditTarget::File, "file-2")
            .ip("unknown"),
    )
    .await;
    let row = sqlx::query(r#"SELECT "actorId", ip, metadata FROM audit_log WHERE "targetId" = 'file-2'"#)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(row.get::<Option<String>, _>("actorId"), None);
    assert_eq!(row.get::<Option<String>, _>("ip"), None);
    assert_eq!(row.get::<Value, _>("metadata"), json!({}));
}

#[sqlx::test(migrations = "../../migrations")]
async fn audit_failure_is_swallowed(db: PgPool) {
    // An actor that does not exist violates the foreign key; `record` must not panic or fail.
    audit::record(
        &db,
        AuditEntry::new(AuditAction::UserCreate).actor("missing-user"),
    )
    .await;
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM audit_log")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

#[sqlx::test(migrations = "../../migrations")]
async fn notify_persists_deduplicated_rows_and_publishes_the_ts_payload(db: PgPool) {
    let redis = redis();
    let (alice, bob) = (insert_user(&db).await, insert_user(&db).await);
    let file = insert_file(&db, &alice, "report.pdf").await;

    let mut pubsub = redis.client.get_async_pubsub().await.unwrap();
    pubsub.subscribe(channel(&bob)).await.unwrap();

    let long = "x".repeat(600);
    let input = NotifyInput {
        kind: NotificationKind::Share,
        message: &long,
        file_id: Some(&file),
    };
    notify::notify(&db, &redis, [&bob, &alice, &bob], &input)
        .await
        .unwrap();

    let rows = sqlx::query(
        r#"SELECT "userId", "fileId", type, message, "readAt" IS NULL AS unread FROM notification"#,
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(rows.len(), 2);
    for row in &rows {
        assert_eq!(
            row.get::<Option<String>, _>("fileId").as_deref(),
            Some(file.as_str())
        );
        assert_eq!(row.get::<String, _>("type"), "SHARE");
        assert_eq!(row.get::<String, _>("message").len(), 500);
        assert!(row.get::<bool, _>("unread"));
    }

    let message = tokio::time::timeout(WAIT, pubsub.on_message().next())
        .await
        .unwrap()
        .unwrap();
    let payload: String = message.get_payload().unwrap();
    assert_eq!(payload, encode_payload(&input).unwrap());
    assert_eq!(
        serde_json::from_str::<Value>(&payload).unwrap(),
        json!({ "type": "SHARE", "message": long, "fileId": file })
    );
}

#[sqlx::test(migrations = "../../migrations")]
async fn notify_file_owner_skips_the_owner_acting_on_their_own_file(db: PgPool) {
    let redis = redis();
    let (owner, editor) = (insert_user(&db).await, insert_user(&db).await);
    let file = insert_file(&db, &owner, "plan.md").await;

    notify::notify_file_owner(&db, &redis, &file, &owner, NotificationKind::Note, |n| {
        format!("note on {n}")
    })
    .await
    .unwrap();
    notify::notify_file_owner(&db, &redis, &file, &editor, NotificationKind::Note, |n| {
        format!("note on {n}")
    })
    .await
    .unwrap();
    notify::notify_file_owner(
        &db,
        &redis,
        "no-such-file",
        &editor,
        NotificationKind::Note,
        |n| format!("note on {n}"),
    )
    .await
    .unwrap();

    let rows = sqlx::query(r#"SELECT "userId", message FROM notification"#)
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].get::<String, _>("userId"), owner);
    assert_eq!(rows[0].get::<String, _>("message"), "note on plan.md");
}

#[tokio::test]
async fn hub_delivers_payloads_unchanged_over_one_connection_and_cleans_up() {
    let redis = redis();
    let hub = connected_hub(&redis).await;

    // 1 000 concurrent streams, two of them for the same user.
    let users: Vec<String> = (0..999).map(|_| new_cuid()).collect();
    let mut subs: Vec<_> = users.iter().map(|u| hub.subscribe(u)).collect();
    let mut twin = hub.subscribe(&users[0]);
    assert_eq!(hub.user_count(), 999);

    // A payload as the TS notify() writes it, published by a different connection.
    let ts_payload = r#"{"type":"MENTION","message":"Ana mentioned you on \"q4.xlsx\"","fileId":"f-1"}"#;
    publish(&redis, &channel(&users[0]), ts_payload).await;
    publish(&redis, &channel(&users[500]), "second").await;

    let first = tokio::time::timeout(WAIT, subs[0].recv()).await.unwrap().unwrap();
    assert_eq!(&*first, ts_payload);
    let copy = tokio::time::timeout(WAIT, twin.recv()).await.unwrap().unwrap();
    assert_eq!(&*copy, ts_payload);
    let other = tokio::time::timeout(WAIT, subs[500].recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&*other, "second");

    assert_eq!(
        hub.connections_opened(),
        1,
        "one Redis subscriber for every stream"
    );

    drop(twin);
    assert_eq!(hub.user_count(), 999, "users[0] still has a stream");
    subs.clear();
    assert_eq!(hub.user_count(), 0, "channels are removed with their last stream");

    hub.shutdown();
}

#[tokio::test]
async fn lagging_stream_skips_missed_payloads_and_keeps_receiving() {
    let redis = redis();
    let hub = connected_hub(&redis).await;
    let user = new_cuid();
    let mut sub = hub.subscribe(&user);

    let total = PER_USER_CAPACITY * 3;
    for i in 0..total {
        publish(&redis, &channel(&user), &i.to_string()).await;
    }
    let last = (total - 1).to_string();
    let mut received = 0;
    loop {
        let payload = tokio::time::timeout(WAIT, sub.recv()).await.unwrap().unwrap();
        received += 1;
        if *payload == *last {
            break;
        }
    }
    assert!(
        received < total,
        "older payloads were skipped ({received} of {total} received)"
    );

    publish(&redis, &channel(&user), "after").await;
    let after = tokio::time::timeout(WAIT, sub.recv()).await.unwrap().unwrap();
    assert_eq!(&*after, "after");
    hub.shutdown();
}

#[tokio::test]
async fn shutdown_ends_open_and_new_subscriptions() {
    let redis = redis();
    let hub = connected_hub(&redis).await;
    let user = new_cuid();
    let stream = hub.subscribe(&user).into_stream();

    hub.shutdown();
    let items: Vec<_> = tokio::time::timeout(WAIT, stream.collect::<Vec<_>>())
        .await
        .unwrap();
    assert_eq!(items, Vec::<anticloud_core::realtime::Payload>::new());
    let mut late = hub.subscribe(&user);
    assert!(late.recv().await.is_none());
    assert_eq!(hub.user_count(), 0);
}

#[tokio::test]
async fn hub_reconnects_after_its_connection_is_killed_without_ending_streams() {
    // The hub's connection selects its own logical database, so CLIENT LIST can tell it apart
    // from every other pub/sub connection on the shared dev Redis.
    const DB: u8 = 13;
    let base = redis_url();
    let hub_redis = RedisHandle::connect(&format!("{}/{DB}", base.trim_end_matches('/')).into()).unwrap();
    let admin = redis();
    let hub = connected_hub(&hub_redis).await;
    let user = new_cuid();
    let mut sub = hub.subscribe(&user);

    let clients: String = ::redis::cmd("CLIENT")
        .arg("LIST")
        .arg("TYPE")
        .arg("pubsub")
        .query_async(&mut admin.conn())
        .await
        .unwrap();
    let ids: Vec<&str> = clients
        .lines()
        .filter(|line| line.split(' ').any(|field| field == format!("db={DB}")))
        .filter_map(|line| line.split(' ').find_map(|field| field.strip_prefix("id=")))
        .collect();
    assert!(!ids.is_empty(), "hub connection not found in CLIENT LIST");
    for id in ids {
        let _: i64 = ::redis::cmd("CLIENT")
            .arg("KILL")
            .arg("ID")
            .arg(id)
            .query_async(&mut admin.conn())
            .await
            .unwrap();
    }

    eventually("hub reconnected", || {
        hub.connections_opened() >= 2 && hub.is_connected()
    })
    .await;
    publish(&admin, &channel(&user), "after-reconnect").await;
    let payload = tokio::time::timeout(WAIT, sub.recv()).await.unwrap().unwrap();
    assert_eq!(&*payload, "after-reconnect");
    hub.shutdown();
}
