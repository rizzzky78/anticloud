//! `anticloud-cli backfill`: one-off passes over rows stored before a feature existed (R10.4,
//! R11.2; ports of `scripts/backfill-thumbnails.ts`, `scripts/backfill-checksums.ts` and
//! `scripts/backfill-scans.ts`).
//!
//! All are safe to stop and re-run: thumbnails select only files still without a preview,
//! checksums only rows whose `sha256` is still NULL (unreadable objects get `''`, so a broken
//! object is not retried forever), and scans only rows not yet `PENDING`.

use anticloud_core::checksum::sha256_of_stream;
use anticloud_core::ctx::Ctx;
use anticloud_core::jobs::JobQueue;
use anticloud_core::model::JobType;
use anticloud_core::preview_kind::supports_thumbnail;
use anticloud_core::storage::Storage;
use clap::Subcommand;
use serde_json::json;

/// Files read per thumbnail query (`take: 500`).
const THUMBNAIL_BATCH: i64 = 500;
/// `maxAttempts` of thumbnail jobs (`queueThumbnail`).
const THUMBNAIL_MAX_ATTEMPTS: i32 = 2;
/// Rows read per scan query (`BATCH_SIZE`).
const SCAN_BATCH: i64 = 500;
/// `maxAttempts` of scan jobs (`queueScan`).
const SCAN_MAX_ATTEMPTS: i32 = 8;

/// `backfill` subcommands.
#[derive(Debug, Subcommand)]
pub enum BackfillCommand {
    /// Queue THUMBNAIL jobs for live files that have no preview yet.
    Thumbnails {
        /// Also queue files whose content produced no preview before (e.g. after installing
        /// ffmpeg or poppler, or enabling Gotenberg).
        #[arg(long, alias = "all")]
        retry_failed: bool,
    },
    /// Queue virus scans for files and versions that were never scanned. Run it off-hours:
    /// scans share the scan lane with new uploads.
    Scans {
        /// Also rescan CLEAN and SKIPPED content (to apply new signatures).
        #[arg(long)]
        all: bool,
        /// Also rescan FAILED content (after a clamd outage).
        #[arg(long)]
        failed: bool,
    },
    /// Compute SHA-256 for files and versions stored before checksums existed.
    Checksums {
        /// Rows read per query.
        #[arg(long, default_value_t = 100, value_parser = clap::value_parser!(i64).range(1..=10_000))]
        batch: i64,
    },
}

/// Run one `backfill` subcommand.
pub async fn run(command: BackfillCommand, ctx: &Ctx) -> anyhow::Result<()> {
    match command {
        BackfillCommand::Thumbnails { retry_failed } => {
            let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
            let queued = thumbnails(ctx, &queue, retry_failed).await?;
            let suffix = if retry_failed {
                ", failed previews included"
            } else {
                ""
            };
            println!("Queued thumbnail generation for {queued} file(s){suffix}.");
        }
        BackfillCommand::Scans { all, failed } => {
            anyhow::ensure!(
                ctx.config.clamav_enabled(),
                "Antivirus scanning is off: set CLAMAV_HOST (and start the clamav service) before running backfill scans."
            );
            let queue = JobQueue::new(ctx.db.clone(), ctx.redis.clone());
            let (files, versions) = scans(ctx, &queue, all, failed).await?;
            println!("Queued virus scans for {files} file(s) and {versions} version(s).");
        }
        BackfillCommand::Checksums { batch } => {
            let report = checksums(ctx, batch).await?;
            println!(
                "Hashed {} file(s) and {} version(s); {} failure(s).",
                report.files, report.versions, report.failures
            );
        }
    }
    Ok(())
}

/// Queue a thumbnail for every live file without one; returns how many were queued.
async fn thumbnails(ctx: &Ctx, queue: &JobQueue, retry_failed: bool) -> anyhow::Result<u64> {
    let office_enabled = ctx.config.office_previews_enabled();
    let mut cursor = String::new();
    let mut queued = 0;
    loop {
        let batch = sqlx::query!(
            r#"SELECT id, "mimeType" AS mime_type, size, "displayName" AS display_name FROM file
            WHERE "deletedAt" IS NULL AND "thumbnailKey" IS NULL
                AND ($1 OR "thumbnailFailedAt" IS NULL) AND id > $2
            ORDER BY id LIMIT $3"#,
            retry_failed,
            cursor,
            THUMBNAIL_BATCH,
        )
        .fetch_all(&ctx.db)
        .await?;
        let Some(last) = batch.last() else { break };
        cursor.clone_from(&last.id);
        for file in &batch {
            let size = u64::try_from(file.size).unwrap_or(0);
            if !supports_thumbnail(&file.mime_type, size, &file.display_name, office_enabled) {
                continue;
            }
            // ponytail: same job as W3-A's `core::content::queue_thumbnail`, enqueued on the given
            // queue so tests can use their own keys; switch once that producer takes a queue.
            queue
                .enqueue_raw(
                    JobType::Thumbnail,
                    json!({ "fileId": file.id }),
                    THUMBNAIL_MAX_ATTEMPTS,
                )
                .await?;
            queued += 1;
        }
    }
    Ok(queued)
}

/// Move unscanned rows (plus CLEAN/SKIPPED with `all`, FAILED with `failed`) to `PENDING` and
/// queue a scan of each; returns `(files, versions)` queued. Both tables are walked by id, so a
/// write racing the run never stalls the walk.
async fn scans(ctx: &Ctx, queue: &JobQueue, all: bool, failed: bool) -> anyhow::Result<(u64, u64)> {
    let mut files = 0;
    let mut cursor = String::new();
    loop {
        let batch = sqlx::query!(
            r#"UPDATE file SET "scanStatus" = 'PENDING' WHERE id IN (
                SELECT id FROM file
                WHERE ("scanStatus" IS NULL OR ($1 AND "scanStatus" IN ('CLEAN', 'SKIPPED'))
                    OR ($2 AND "scanStatus" = 'FAILED')) AND id > $3
                ORDER BY id LIMIT $4)
            RETURNING id, "objectKey" AS object_key"#,
            all,
            failed,
            cursor,
            SCAN_BATCH,
        )
        .fetch_all(&ctx.db)
        .await?;
        let Some(last) = batch.iter().map(|row| &row.id).max() else {
            break;
        };
        cursor.clone_from(last);
        for row in &batch {
            enqueue_scan(queue, &row.object_key).await?;
        }
        files += batch.len() as u64;
        println!("  files: {files} queued");
    }

    let mut versions = 0;
    cursor.clear();
    loop {
        let batch = sqlx::query!(
            r#"UPDATE file_version SET "scanStatus" = 'PENDING' WHERE id IN (
                SELECT id FROM file_version
                WHERE ("scanStatus" IS NULL OR ($1 AND "scanStatus" IN ('CLEAN', 'SKIPPED'))
                    OR ($2 AND "scanStatus" = 'FAILED')) AND id > $3
                ORDER BY id LIMIT $4)
            RETURNING id, "objectKey" AS object_key"#,
            all,
            failed,
            cursor,
            SCAN_BATCH,
        )
        .fetch_all(&ctx.db)
        .await?;
        let Some(last) = batch.iter().map(|row| &row.id).max() else {
            break;
        };
        cursor.clone_from(last);
        for row in &batch {
            enqueue_scan(queue, &row.object_key).await?;
        }
        versions += batch.len() as u64;
        println!("  versions: {versions} queued");
    }
    Ok((files, versions))
}

/// The job `core::content::queue_scan` enqueues.
// ponytail: enqueued on the given queue so tests can use their own keys; switch to
// `content::queue_scan` once it takes a queue.
async fn enqueue_scan(queue: &JobQueue, object_key: &str) -> anyhow::Result<()> {
    queue
        .enqueue_raw(
            JobType::VirusScan,
            json!({ "objectKey": object_key }),
            SCAN_MAX_ATTEMPTS,
        )
        .await?;
    Ok(())
}

/// Counts reported by [`checksums`].
#[derive(Debug, Default, PartialEq, Eq)]
struct ChecksumReport {
    files: u64,
    versions: u64,
    failures: u64,
}

/// Hash every file and version whose `sha256` is NULL.
async fn checksums(ctx: &Ctx, batch: i64) -> anyhow::Result<ChecksumReport> {
    let mut report = ChecksumReport::default();
    loop {
        let rows = sqlx::query!(
            r#"SELECT id, "objectKey" AS object_key, size FROM file WHERE sha256 IS NULL LIMIT $1"#,
            batch
        )
        .fetch_all(&ctx.db)
        .await?;
        if rows.is_empty() {
            break;
        }
        for file in rows {
            match hash(&ctx.storage, &file.object_key).await {
                Ok((sha256, bytes)) => {
                    if i64::try_from(bytes).ok() != Some(file.size) {
                        eprintln!(
                            "Size mismatch for file {}: stored {}, object {bytes}",
                            file.id, file.size
                        );
                    }
                    // Only written if the content was not replaced meanwhile.
                    sqlx::query!(
                        r#"UPDATE file SET sha256 = $3 WHERE id = $1 AND "objectKey" = $2"#,
                        file.id,
                        file.object_key,
                        sha256,
                    )
                    .execute(&ctx.db)
                    .await?;
                    report.files += 1;
                }
                Err(err) => {
                    report.failures += 1;
                    eprintln!("Failed to hash file {}: {err:#}", file.id);
                    sqlx::query!(
                        r#"UPDATE file SET sha256 = '' WHERE id = $1 AND sha256 IS NULL"#,
                        file.id
                    )
                    .execute(&ctx.db)
                    .await?;
                }
            }
        }
    }

    loop {
        let rows = sqlx::query!(
            r#"SELECT id, "objectKey" AS object_key FROM file_version WHERE sha256 IS NULL LIMIT $1"#,
            batch
        )
        .fetch_all(&ctx.db)
        .await?;
        if rows.is_empty() {
            break;
        }
        for version in rows {
            let sha256 = match hash(&ctx.storage, &version.object_key).await {
                Ok((sha256, _)) => {
                    report.versions += 1;
                    sha256
                }
                Err(err) => {
                    report.failures += 1;
                    eprintln!("Failed to hash version {}: {err:#}", version.id);
                    String::new()
                }
            };
            sqlx::query!(
                r#"UPDATE file_version SET sha256 = $2 WHERE id = $1"#,
                version.id,
                sha256
            )
            .execute(&ctx.db)
            .await?;
        }
    }
    Ok(report)
}

/// Stream an object through SHA-256: `(hex digest, bytes read)`.
async fn hash(storage: &Storage, key: &str) -> anyhow::Result<(String, u64)> {
    let body = storage.get_stream(key, None).await?;
    Ok(sha256_of_stream(body.into_async_read()).await?)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::sync::Arc;

    use anticloud_core::config::Config;
    use anticloud_core::ids::{new_cuid, new_uuid};
    use anticloud_core::redis::RedisHandle;
    use sqlx::PgPool;

    use super::*;

    fn env(name: &str) -> String {
        std::env::var(name).unwrap_or_else(|_| panic!("{name} must be set (backend/docker-compose.dev.yml)"))
    }

    /// A `Ctx` on the test database with its own MinIO bucket.
    async fn test_ctx(db: PgPool) -> Ctx {
        let vars: HashMap<String, String> = [
            ("DATABASE_URL", env("DATABASE_URL")),
            ("REDIS_URL", env("TEST_REDIS_URL")),
            ("MINIO_ENDPOINT", env("TEST_MINIO_ENDPOINT")),
            ("MINIO_PORT", env("TEST_MINIO_PORT")),
            ("MINIO_ACCESS_KEY", env("TEST_MINIO_ACCESS_KEY")),
            ("MINIO_SECRET_KEY", env("TEST_MINIO_SECRET_KEY")),
            ("MINIO_BUCKET", format!("test-{}", new_cuid())),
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

    async fn drop_bucket(storage: &Storage) {
        let listed = storage
            .client()
            .list_objects_v2()
            .bucket(storage.bucket())
            .send()
            .await
            .unwrap();
        let keys: Vec<String> = listed
            .contents()
            .iter()
            .filter_map(|o| o.key().map(str::to_owned))
            .collect();
        storage.remove_many(&keys).await.unwrap();
        storage
            .client()
            .delete_bucket()
            .bucket(storage.bucket())
            .send()
            .await
            .unwrap();
    }

    /// Insert a live file row; returns its id.
    async fn file(db: &PgPool, name: &str, mime: &str, key: &str, size: i64) -> String {
        let id = new_uuid();
        sqlx::query!(
            r#"INSERT INTO file (id, "displayName", "objectKey", "mimeType", size) VALUES ($1, $2, $3, $4, $5)"#,
            id,
            name,
            key,
            mime,
            size,
        )
        .execute(db)
        .await
        .unwrap();
        id
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn thumbnail_backfill_queues_previewable_files_without_a_thumbnail(db: PgPool) {
        let ctx = test_ctx(db.clone()).await;
        let queue =
            JobQueue::with_key_prefix(db.clone(), ctx.redis.clone(), &format!("test:{}:job", new_cuid()));
        let missing = file(&db, "a.png", "image/png", "files/a", 10).await;
        let failed = file(&db, "b.png", "image/png", "files/b", 10).await;
        let done = file(&db, "c.png", "image/png", "files/c", 10).await;
        let deleted = file(&db, "d.png", "image/png", "files/d", 10).await;
        file(&db, "e.zip", "application/zip", "files/e", 10).await;
        sqlx::query!(
            r#"UPDATE file SET "thumbnailFailedAt" = now() WHERE id = $1"#,
            failed
        )
        .execute(&db)
        .await
        .unwrap();
        sqlx::query!(
            r#"UPDATE file SET "thumbnailKey" = 'thumbs/c' WHERE id = $1"#,
            done
        )
        .execute(&db)
        .await
        .unwrap();
        sqlx::query!(r#"UPDATE file SET "deletedAt" = now() WHERE id = $1"#, deleted)
            .execute(&db)
            .await
            .unwrap();

        assert_eq!(thumbnails(&ctx, &queue, false).await.unwrap(), 1);
        assert_eq!(thumbnails(&ctx, &queue, true).await.unwrap(), 2);
        // Once the job ran, a re-run has nothing left to do.
        sqlx::query!(
            r#"UPDATE file SET "thumbnailKey" = 'thumbs/a' WHERE id = $1"#,
            missing
        )
        .execute(&db)
        .await
        .unwrap();
        assert_eq!(thumbnails(&ctx, &queue, false).await.unwrap(), 0);

        let keys = queue.keys(anticloud_core::jobs::Lane::Default);
        let _: usize = ::redis::AsyncCommands::del(&mut ctx.redis.conn(), &keys.queue)
            .await
            .unwrap();
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn scan_backfill_queues_unscanned_content_once(db: PgPool) {
        let ctx = test_ctx(db.clone()).await;
        let queue =
            JobQueue::with_key_prefix(db.clone(), ctx.redis.clone(), &format!("test:{}:job", new_cuid()));
        let never = file(&db, "a.txt", "text/plain", "files/a", 1).await;
        let clean = file(&db, "b.txt", "text/plain", "files/b", 1).await;
        let failed = file(&db, "c.txt", "text/plain", "files/c", 1).await;
        for (id, status) in [(&clean, "CLEAN"), (&failed, "FAILED")] {
            sqlx::query(r#"UPDATE file SET "scanStatus" = $2::"ScanStatus" WHERE id = $1"#)
                .bind(id)
                .bind(status)
                .execute(&db)
                .await
                .unwrap();
        }
        sqlx::query!(
            r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "uploadedAt")
            VALUES ('v1', $1, 1, 'files/a-v1', 'text/plain', 1, now())"#,
            never
        )
        .execute(&db)
        .await
        .unwrap();

        assert_eq!(scans(&ctx, &queue, false, false).await.unwrap(), (1, 1));
        // Queued rows are PENDING now, so a re-run only picks up what the flags add.
        assert_eq!(scans(&ctx, &queue, false, false).await.unwrap(), (0, 0));
        assert_eq!(scans(&ctx, &queue, true, true).await.unwrap(), (2, 0));
        let payloads = sqlx::query_scalar!(
            r#"SELECT payload->>'objectKey' AS "key!" FROM job WHERE type = 'VIRUS_SCAN' ORDER BY payload->>'objectKey'"#
        )
        .fetch_all(&db)
        .await
        .unwrap();
        assert_eq!(payloads, ["files/a", "files/a-v1", "files/b", "files/c"]);

        let keys = queue.keys(anticloud_core::jobs::Lane::Scan);
        let _: usize = ::redis::AsyncCommands::del(&mut ctx.redis.conn(), &keys.queue)
            .await
            .unwrap();
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn checksum_backfill_is_resumable_and_marks_unreadable_objects(db: PgPool) {
        let ctx = test_ctx(db.clone()).await;
        let content = b"checksum me";
        ctx.storage
            .put_stream("files/ok", content.as_slice(), None, "text/plain")
            .await
            .unwrap();
        let ok = file(&db, "ok.txt", "text/plain", "files/ok", 11).await;
        let lost = file(&db, "lost.txt", "text/plain", "files/lost", 5).await;
        sqlx::query!(
            r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "uploadedAt")
            VALUES ('v1', $1, 1, 'files/ok-v1', 'text/plain', 11, now())"#,
            ok
        )
        .execute(&db)
        .await
        .unwrap();
        ctx.storage
            .put_stream("files/ok-v1", content.as_slice(), None, "text/plain")
            .await
            .unwrap();

        let report = checksums(&ctx, 1).await.unwrap();
        assert_eq!(
            report,
            ChecksumReport {
                files: 1,
                versions: 1,
                failures: 1
            }
        );
        let (digest, _) = sha256_of_stream(content.as_slice()).await.unwrap();
        let stored = sqlx::query_scalar!(r#"SELECT sha256 FROM file WHERE id = $1"#, ok)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(stored.as_deref(), Some(digest.as_str()));
        let marked = sqlx::query_scalar!(r#"SELECT sha256 FROM file WHERE id = $1"#, lost)
            .fetch_one(&db)
            .await
            .unwrap();
        assert_eq!(marked.as_deref(), Some(""));

        // Everything is hashed or marked: a second run does nothing.
        assert_eq!(checksums(&ctx, 1).await.unwrap(), ChecksumReport::default());
        drop_bucket(&ctx.storage).await;
    }
}
