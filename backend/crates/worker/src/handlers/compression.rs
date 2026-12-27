//! `COMPRESSION` jobs (R10.1; port of `lib/compression.ts#compressFile`).
//!
//! The source object is streamed through gzip straight into a `derived/` object, then a
//! read-only derivative row is inserted next to the original. Nothing is buffered beyond one
//! upload part, so file size does not bound memory.

use anticloud_core::compression::is_already_compressed;
use anticloud_core::content::queue_scan;
use anticloud_core::ctx::Ctx;
use anticloud_core::error::{AppError, AppResult};
use anticloud_core::files::compress::GZIP_MIME;
use anticloud_core::model::{File, ScanStatus};
use anticloud_core::quota::{assert_within_quota_locked, bust_storage_usage};
use anticloud_core::scan::{ScanPolicy, ScannedContent, initial_scan_status, scan_block};
use anticloud_core::storage::{KeyPrefix, build_object_key};
use anyhow::{Context, bail};
use async_compression::tokio::bufread::GzipEncoder;
use chrono::Utc;
use serde_json::json;

/// Compress `file_id` into a new derived file and return `{ derivedFileId }`.
pub async fn compress_file(ctx: &Ctx, file_id: &str) -> anyhow::Result<serde_json::Value> {
    let Some(original) = File::find(&ctx.db, file_id).await? else {
        bail!("Original file not found");
    };
    let policy = ScanPolicy::from(ctx.config.as_ref());
    // Blocked content is never copied into a derivative (viewer = nobody).
    if scan_block(policy, ScannedContent::from(&original), None).is_some() {
        bail!("File is blocked by antivirus");
    }
    // Gzip cannot meaningfully shrink formats that are already compressed.
    if is_already_compressed(&original.mime_type) {
        bail!("File type is already compressed");
    }

    let target = build_object_key(None, KeyPrefix::Derived, None);
    let source = ctx.storage.get_stream(&original.object_key, None).await?;
    let gzip = GzipEncoder::new(source.into_async_read());
    let (id, key, source_id) = (target.id.as_str(), target.key.as_str(), &original.id);
    ctx.storage
        .put_compensated(key, gzip, None, GZIP_MIME, |stored| async move {
            insert_derivative(ctx, source_id, id, key, stored.size, &stored.sha256, policy).await
        })
        .await
        .context("storing the compressed copy")?;

    bust_storage_usage(&ctx.redis, [original.owner_id.as_deref()]).await;
    // The derivative is new content: scan it, without failing the finished job.
    if let Err(err) = queue_scan(ctx, &target.key).await {
        tracing::error!(file_id = %target.id, error = %err, "failed to queue scan of compressed copy");
    }
    Ok(json!({ "derivedFileId": target.id }))
}

/// Insert the derivative row: same owner, folder, visibility and lock as the original,
/// read-only, linked through `derivedFromId`. Refused when the owner's quota has no room for it.
async fn insert_derivative(
    ctx: &Ctx,
    original_id: &str,
    id: &str,
    object_key: &str,
    size: u64,
    sha256: &str,
    policy: ScanPolicy,
) -> AppResult<()> {
    let now = Utc::now().naive_utc();
    let size = i64::try_from(size).map_err(AppError::internal)?;
    // Every access rule is copied from the row as it is now: the gzip of a large file takes a
    // while, and a lock or restriction set meanwhile must cover the copy too.
    let mut tx = ctx.db.begin().await?;
    let owner_id = sqlx::query_scalar!(r#"SELECT "ownerId" FROM file WHERE id = $1"#, original_id)
        .fetch_optional(&mut *tx)
        .await?
        .flatten();
    let default_quota = ctx.config.default_storage_quota_mb;
    assert_within_quota_locked(&mut tx, default_quota, owner_id.as_deref(), size).await?;
    let inserted = sqlx::query!(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size,
            sha256, "scanStatus", visibility, "guestAccess", "accessPasswordHash", "isMentionRestricted",
            "expiresAt", "isReadOnly", "derivedFromId", "createdAt", "updatedAt")
        SELECT $1, "ownerId", "displayName" || '.gz', "folderPath", $2, $3, $4, $5, $6, visibility,
            "guestAccess", "accessPasswordHash", "isMentionRestricted", "expiresAt", TRUE, id, $7, $7
        FROM file WHERE id = $8"#,
        id,
        object_key,
        GZIP_MIME,
        size,
        sha256,
        initial_scan_status(policy) as Option<ScanStatus>,
        now,
        original_id,
    )
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(AppError::not_found("Original file not found"));
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use anticloud_core::checksum::sha256_of_stream;
    use anticloud_core::model::{File, Visibility};
    use async_compression::tokio::bufread::GzipDecoder;
    use sqlx::PgPool;

    use super::*;
    use crate::test_support::{NewFile, drop_bucket, insert_file, insert_user, list_keys, put, test_ctx};

    /// 50 MiB of numbered text lines.
    fn text_50_mib() -> Vec<u8> {
        let mut text = Vec::with_capacity(50 * 1024 * 1024 + 64);
        let mut line = 0u64;
        while text.len() < 50 * 1024 * 1024 {
            text.extend_from_slice(
                format!("line {line}: the quick brown fox jumps over the lazy dog\n").as_bytes(),
            );
            line += 1;
        }
        text.truncate(50 * 1024 * 1024);
        text
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_50_mib_text_file_round_trips_through_gzip(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let owner = insert_user(&ctx.db, anticloud_core::model::Role::Viewer).await;
        let text = text_50_mib();
        let key = put(&ctx.storage, &text, "text/plain").await;
        let id = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: Some(&owner),
                display_name: "big.txt",
                mime_type: "text/plain",
                object_key: &key,
                size: i64::try_from(text.len()).unwrap(),
                scan_status: None,
                visibility: Visibility::Public,
            },
        )
        .await;

        let result = compress_file(&ctx, &id).await.unwrap();
        let derived_id = result["derivedFileId"].as_str().unwrap();
        assert_eq!(result, json!({ "derivedFileId": derived_id }));

        let derived = File::find(&ctx.db, derived_id).await.unwrap().unwrap();
        assert_eq!(derived.display_name, "big.txt.gz");
        assert_eq!(derived.mime_type, GZIP_MIME);
        assert!(derived.is_read_only);
        assert_eq!(derived.derived_from_id.as_deref(), Some(id.as_str()));
        assert_eq!(derived.owner_id.as_deref(), Some(owner.as_str()));
        assert_eq!(derived.visibility, Visibility::Public);
        assert!(derived.object_key.starts_with("derived/"));
        let stored = ctx.storage.stat(&derived.object_key).await.unwrap().unwrap();
        assert_eq!(i64::try_from(stored.size).unwrap(), derived.size);
        assert!(derived.size < i64::try_from(text.len()).unwrap() / 5);

        let body = ctx.storage.get_stream(&derived.object_key, None).await.unwrap();
        let gunzipped = GzipDecoder::new(body.into_async_read());
        let (restored, restored_len) = sha256_of_stream(gunzipped).await.unwrap();
        let (original, _) = sha256_of_stream(text.as_slice()).await.unwrap();
        assert_eq!((restored, restored_len), (original, text.len() as u64));
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn compressed_and_missing_sources_are_refused_with_the_ts_messages(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let key = put(&ctx.storage, b"PNG", "image/png").await;
        let id = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: None,
                display_name: "photo.png",
                mime_type: "image/png",
                object_key: &key,
                size: 3,
                scan_status: None,
                visibility: Visibility::Private,
            },
        )
        .await;
        let err = compress_file(&ctx, &id).await.unwrap_err();
        assert_eq!(err.to_string(), "File type is already compressed");
        let err = compress_file(&ctx, "missing").await.unwrap_err();
        assert_eq!(err.to_string(), "Original file not found");
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn the_copy_keeps_every_access_rule_of_its_source(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let owner = insert_user(&ctx.db, anticloud_core::model::Role::Viewer).await;
        let key = put(&ctx.storage, b"for some eyes only", "text/plain").await;
        let id = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: Some(&owner),
                display_name: "plan.txt",
                mime_type: "text/plain",
                object_key: &key,
                size: 18,
                scan_status: None,
                visibility: Visibility::Public,
            },
        )
        .await;
        sqlx::query(
            r#"UPDATE file SET "isMentionRestricted" = TRUE, "accessPasswordHash" = 'hash',
                "expiresAt" = '2999-01-01' WHERE id = $1"#,
        )
        .bind(&id)
        .execute(&ctx.db)
        .await
        .unwrap();

        let result = compress_file(&ctx, &id).await.unwrap();
        let derived = File::find(&ctx.db, result["derivedFileId"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap();
        let source = File::find(&ctx.db, &id).await.unwrap().unwrap();
        assert!(derived.is_mention_restricted);
        assert_eq!(derived.access_password_hash, source.access_password_hash);
        assert!(source.expires_at.is_some());
        assert_eq!(derived.expires_at, source.expires_at);
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_copy_that_does_not_fit_the_quota_is_refused(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let owner = insert_user(&ctx.db, anticloud_core::model::Role::Viewer).await;
        sqlx::query(r#"UPDATE "user" SET "storageQuota" = 20 WHERE id = $1"#)
            .bind(&owner)
            .execute(&ctx.db)
            .await
            .unwrap();
        let key = put(&ctx.storage, b"almost at the quota", "text/plain").await;
        let id = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: Some(&owner),
                display_name: "plan.txt",
                mime_type: "text/plain",
                object_key: &key,
                size: 19,
                scan_status: None,
                visibility: Visibility::Private,
            },
        )
        .await;
        compress_file(&ctx, &id).await.unwrap_err();
        let files: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM file")
            .fetch_one(&ctx.db)
            .await
            .unwrap();
        assert_eq!(files, 1);
        assert_eq!(
            list_keys(&ctx.storage, "").await,
            [key],
            "the compressed bytes are gone too"
        );
        drop_bucket(&ctx.storage).await;
    }
}
