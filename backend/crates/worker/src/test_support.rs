//! Test fixtures for the handlers: a real `Ctx` on the `#[sqlx::test]` database, the dev Redis
//! and a fresh MinIO bucket (`backend/docker-compose.dev.yml` `TEST_*` variables).

use std::collections::HashMap;
use std::sync::Arc;

use anticloud_core::config::Config;
use anticloud_core::ctx::Ctx;
use anticloud_core::ids::new_cuid;
use anticloud_core::model::{Role, ScanStatus, Visibility};
use anticloud_core::redis::RedisHandle;
use anticloud_core::storage::Storage;
use chrono::Utc;
use sqlx::PgPool;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set (backend/docker-compose.dev.yml)"))
}

/// A `Ctx` with its own bucket; `extra` overrides config variables (e.g. `CLAMAV_HOST`).
pub async fn test_ctx(db: PgPool, extra: &[(&str, &str)]) -> Ctx {
    let bucket = format!("test-{}", new_cuid());
    let mut vars: HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL")),
        ("REDIS_URL", env("TEST_REDIS_URL")),
        ("MINIO_ENDPOINT", env("TEST_MINIO_ENDPOINT")),
        ("MINIO_PORT", env("TEST_MINIO_PORT")),
        ("MINIO_ACCESS_KEY", env("TEST_MINIO_ACCESS_KEY")),
        ("MINIO_SECRET_KEY", env("TEST_MINIO_SECRET_KEY")),
        ("MINIO_BUCKET", bucket),
        (
            "BETTER_AUTH_SECRET",
            "test-better-auth-secret-0123456789abcdef".to_owned(),
        ),
        ("BETTER_AUTH_URL", "http://localhost:3070".to_owned()),
        ("APP_URL", "http://localhost:3070".to_owned()),
        ("CRON_SECRET", "test-cron-secret-0123456".to_owned()),
        (
            "INTERNAL_API_SECRET",
            "test-internal-secret-0123456789abcdef".to_owned(),
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    for (k, v) in extra {
        vars.insert((*k).to_owned(), (*v).to_owned());
    }
    let config = Config::from_map(&vars).unwrap();
    let storage = Storage::new(&config.minio);
    storage.ensure_bucket().await.unwrap();
    let redis = RedisHandle::connect(&config.redis_url).unwrap();
    Ctx {
        config: Arc::new(config),
        db,
        redis,
        storage,
    }
}

/// Keys of every object under `prefix`.
pub async fn list_keys(storage: &Storage, prefix: &str) -> Vec<String> {
    let listed = storage
        .client()
        .list_objects_v2()
        .bucket(storage.bucket())
        .prefix(prefix)
        .send()
        .await
        .unwrap();
    listed
        .contents()
        .iter()
        .filter_map(|object| object.key().map(str::to_owned))
        .collect()
}

/// Remove every object, unfinished upload and the bucket itself.
pub async fn drop_bucket(storage: &Storage) {
    let keys = list_keys(storage, "").await;
    storage.remove_many(&keys).await.unwrap();
    storage
        .abort_stale_multipart(std::time::Duration::ZERO)
        .await
        .unwrap();
    storage
        .client()
        .delete_bucket()
        .bucket(storage.bucket())
        .send()
        .await
        .unwrap();
}

/// Store `bytes` under a new `files/` key and return the key.
pub async fn put(storage: &Storage, bytes: &[u8], content_type: &str) -> String {
    let key = format!("files/test/{}", new_cuid());
    storage
        .put_stream(&key, bytes, Some(bytes.len() as u64), content_type)
        .await
        .unwrap();
    key
}

/// Read a whole object.
pub async fn get(storage: &Storage, key: &str) -> Vec<u8> {
    let body = storage.get_stream(key, None).await.unwrap();
    body.collect().await.unwrap().into_bytes().to_vec()
}

/// Insert a user with `role`; returns its id.
pub async fn insert_user(db: &PgPool, role: Role) -> String {
    let id = new_cuid();
    sqlx::query!(
        r#"INSERT INTO "user" (id, name, email, role) VALUES ($1, 'Test', $1 || '@example.test', $2)"#,
        id,
        role as Role,
    )
    .execute(db)
    .await
    .unwrap();
    id
}

/// A file row to insert with [`insert_file`].
pub struct NewFile<'a> {
    pub owner_id: Option<&'a str>,
    pub display_name: &'a str,
    pub mime_type: &'a str,
    pub object_key: &'a str,
    pub size: i64,
    pub scan_status: Option<ScanStatus>,
    pub visibility: Visibility,
}

/// Insert a file row; returns its id.
pub async fn insert_file(db: &PgPool, file: &NewFile<'_>) -> String {
    let id = anticloud_core::ids::new_uuid();
    sqlx::query!(
        r#"INSERT INTO file (id, "ownerId", "displayName", "objectKey", "mimeType", size, "scanStatus",
            visibility, "updatedAt")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)"#,
        id,
        file.owner_id,
        file.display_name,
        file.object_key,
        file.mime_type,
        file.size,
        file.scan_status as Option<ScanStatus>,
        file.visibility as Visibility,
        Utc::now().naive_utc(),
    )
    .execute(db)
    .await
    .unwrap();
    id
}
