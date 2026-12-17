//! Integration tests for the R0.4 infrastructure handles, against the dev services of
//! `backend/docker-compose.dev.yml` (`TEST_REDIS_URL`, `TEST_MINIO_*`, `DATABASE_URL`).
//! Every key and bucket carries a random test id and is removed at the end.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use anticloud_core::cache::{del, del_by_prefix, get_json, set_json};
use anticloud_core::config::MinioConfig;
use anticloud_core::db;
use anticloud_core::redis::RedisHandle;
use anticloud_core::storage::Storage;
use serde::{Deserialize, Serialize};

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| {
        panic!("{name} must be set; run tests in the cargo toolbox (RUST_MIGRATION.md §8)")
    })
}

fn test_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn redis() -> RedisHandle {
    RedisHandle::connect(&env("TEST_REDIS_URL").into()).unwrap()
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Sample {
    name: String,
    size: u64,
}

#[tokio::test]
async fn cache_round_trips_json_and_deletes_only_its_prefix() {
    let redis = redis();
    let id = test_id();
    let ns_a = format!("test-{id}-a:");
    let ns_b = format!("test-{id}-b:");
    let value = Sample {
        name: "report.pdf".into(),
        size: 42,
    };

    for i in 0..150 {
        set_json(&redis, &format!("{ns_a}{i}"), &value, Some(60))
            .await
            .unwrap();
    }
    set_json(&redis, &format!("{ns_b}keep"), &value, None)
        .await
        .unwrap();

    let read: Option<Sample> = get_json(&redis, &format!("{ns_a}7")).await.unwrap();
    assert_eq!(read, Some(value));
    let missing: Option<Sample> = get_json(&redis, &format!("{ns_a}nope")).await.unwrap();
    assert_eq!(missing, None);

    assert_eq!(del_by_prefix(&redis, &ns_a).await.unwrap(), 150);
    let gone: Option<Sample> = get_json(&redis, &format!("{ns_a}7")).await.unwrap();
    assert_eq!(gone, None);
    let kept: Option<Sample> = get_json(&redis, &format!("{ns_b}keep")).await.unwrap();
    assert!(kept.is_some(), "another namespace must survive del_by_prefix");

    assert_eq!(del(&redis, &[&format!("{ns_b}keep")]).await.unwrap(), 1);
}

#[tokio::test]
async fn unparseable_cache_value_reads_as_miss() {
    let redis = redis();
    let key = format!("test-{}:bad", test_id());
    set_json(&redis, &key, "not a sample", Some(60)).await.unwrap();
    let read: Option<Sample> = get_json(&redis, &key).await.unwrap();
    assert_eq!(read, None);
    del(&redis, &[&key]).await.unwrap();
}

#[tokio::test]
async fn redis_ping_and_dedicated_connection() {
    let redis = redis();
    redis.ping().await.unwrap();
    let mut conn = redis.dedicated().await.unwrap();
    let pong: String = redis::cmd("PING").query_async(&mut conn).await.unwrap();
    assert_eq!(pong, "PONG");
}

#[tokio::test]
async fn storage_ensures_bucket_idempotently() {
    let bucket = format!("anticloud-test-{}", test_id());
    let storage = Storage::new(&MinioConfig {
        endpoint: env("TEST_MINIO_ENDPOINT"),
        port: env("TEST_MINIO_PORT").parse().unwrap(),
        access_key: env("TEST_MINIO_ACCESS_KEY"),
        secret_key: env("TEST_MINIO_SECRET_KEY").into(),
        bucket: bucket.clone(),
        use_ssl: false,
        region: None,
        path_style: None,
    });

    assert!(storage.health().await.is_err(), "bucket must not exist yet");
    storage.ensure_bucket().await.unwrap();
    storage.ensure_bucket().await.unwrap();
    storage.health().await.unwrap();

    storage
        .client()
        .delete_bucket()
        .bucket(&bucket)
        .send()
        .await
        .unwrap();
}

#[tokio::test]
async fn postgres_ping() {
    let pool = db::connect(&env("DATABASE_URL").into(), 2).unwrap();
    db::ping(&pool).await.unwrap();
}
