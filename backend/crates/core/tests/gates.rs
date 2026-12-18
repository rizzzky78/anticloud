//! R4.2 integration tests: quota accounting on a fresh migrated database per test
//! (`#[sqlx::test]` on the dev Postgres) with the `usage:` cache on the dev Redis, and the
//! scan-phase markers.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use anticloud_core::error::AppErrorCode;
use anticloud_core::quota::{assert_within_quota, bust_storage_usage, get_quota_status, get_storage_usage};
use anticloud_core::redis::RedisHandle;
use anticloud_core::scan::{ScanPhase, get_scan_phase, set_scan_phase};
use sqlx::PgPool;

const MIB: i64 = 1024 * 1024;

fn redis() -> RedisHandle {
    let url = std::env::var("TEST_REDIS_URL")
        .unwrap_or_else(|_| panic!("TEST_REDIS_URL must be set; run tests in the cargo toolbox"));
    RedisHandle::connect(&url.into()).unwrap()
}

fn unique(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4().simple())
}

async fn insert_user(db: &PgPool, role: &str, quota: Option<i64>) -> String {
    let id = unique("user");
    sqlx::query(r#"INSERT INTO "user" (id, name, email, role, "storageQuota") VALUES ($1, 'Test', $2, $3::"Role", $4)"#)
        .bind(&id)
        .bind(format!("{id}@example.com"))
        .bind(role)
        .bind(quota)
        .execute(db)
        .await
        .unwrap();
    id
}

async fn insert_file(db: &PgPool, owner: &str, size: i64, trashed: bool) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        r#"INSERT INTO "file" (id, "displayName", "objectKey", "mimeType", size, "ownerId", "deletedAt")
           VALUES ($1, 'f.bin', $2, 'application/octet-stream', $3, $4, CASE WHEN $5 THEN now() END)"#,
    )
    .bind(&id)
    .bind(format!("files/2026/01/01/{id}"))
    .bind(size)
    .bind(owner)
    .bind(trashed)
    .execute(db)
    .await
    .unwrap();
    id
}

async fn insert_version(db: &PgPool, file_id: &str, size: i64) {
    let id = unique("ver");
    sqlx::query(
        r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "uploadedAt")
           VALUES ($1, $2, 1, $3, 'application/octet-stream', $4, now())"#,
    )
    .bind(&id)
    .bind(file_id)
    .bind(format!("files/2026/01/01/{id}"))
    .bind(size)
    .execute(db)
    .await
    .unwrap();
}

#[sqlx::test(migrations = "../../migrations")]
async fn usage_counts_live_trash_and_versions_and_is_cached_until_busted(db: PgPool) {
    let redis = redis();
    let owner = insert_user(&db, "VIEWER", None).await;
    let other = insert_user(&db, "VIEWER", None).await;
    let live = insert_file(&db, &owner, 100, false).await;
    insert_file(&db, &owner, 40, true).await;
    insert_version(&db, &live, 7).await;
    insert_file(&db, &other, 1000, false).await;

    let usage = get_storage_usage(&db, &redis, &owner).await.unwrap();
    assert_eq!(
        (usage.live, usage.trash, usage.versions, usage.total),
        (100, 40, 7, 147)
    );

    insert_file(&db, &owner, 3, false).await;
    let cached = get_storage_usage(&db, &redis, &owner).await.unwrap();
    assert_eq!(cached.total, 147, "served from usage:<userId> until busted");

    bust_storage_usage(&redis, [Some(owner.as_str()), None, Some(owner.as_str())]).await;
    let fresh = get_storage_usage(&db, &redis, &owner).await.unwrap();
    assert_eq!(fresh.total, 150);
    bust_storage_usage(&redis, [Some(owner.as_str())]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn quota_is_enforced_with_the_typescript_message(db: PgPool) {
    let redis = redis();
    let owner = insert_user(&db, "VIEWER", Some(10 * MIB)).await;
    insert_file(&db, &owner, 9 * MIB, false).await;

    assert!(
        assert_within_quota(&db, &redis, 0, Some(&owner), MIB)
            .await
            .is_ok()
    );
    let err = assert_within_quota(&db, &redis, 0, Some(&owner), MIB + 1)
        .await
        .unwrap_err();
    assert_eq!(err.code(), AppErrorCode::BadRequest);
    assert_eq!(
        err.message(),
        "Storage quota exceeded: 1.0 MB free of 10.0 MB. Delete files or empty your recycle bin to free space."
    );
    assert!(assert_within_quota(&db, &redis, 0, None, i64::MAX).await.is_ok());

    let superadmin = insert_user(&db, "SUPERADMIN", Some(1)).await;
    insert_file(&db, &superadmin, 5 * MIB, false).await;
    assert!(
        assert_within_quota(&db, &redis, 0, Some(&superadmin), MIB)
            .await
            .is_ok()
    );

    let defaulted = insert_user(&db, "VIEWER", None).await;
    let status = get_quota_status(&db, &redis, 2, &defaulted).await.unwrap();
    assert_eq!(status.quota, Some(2 * MIB));

    let missing = get_quota_status(&db, &redis, 0, "no-such-user")
        .await
        .unwrap_err();
    assert_eq!(missing.code(), AppErrorCode::NotFound);

    bust_storage_usage(
        &redis,
        [
            Some(owner.as_str()),
            Some(superadmin.as_str()),
            Some(defaulted.as_str()),
        ],
    )
    .await;
}

#[tokio::test]
async fn scan_phase_markers_round_trip() {
    let redis = redis();
    let object_key = format!("files/2026/01/01/{}", uuid::Uuid::new_v4());
    assert_eq!(get_scan_phase(&redis, &object_key).await, ScanPhase::Queued);
    set_scan_phase(&redis, &object_key, Some(ScanPhase::Scanning)).await;
    assert_eq!(get_scan_phase(&redis, &object_key).await, ScanPhase::Scanning);
    set_scan_phase(&redis, &object_key, Some(ScanPhase::Retrying)).await;
    assert_eq!(get_scan_phase(&redis, &object_key).await, ScanPhase::Retrying);
    set_scan_phase(&redis, &object_key, None).await;
    assert_eq!(get_scan_phase(&redis, &object_key).await, ScanPhase::Queued);
}
