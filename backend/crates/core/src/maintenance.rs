//! Scheduled maintenance passes (R9.3; port of `lib/maintenance.ts`).
//!
//! One pass expires TTL-reached files into the recycle bin, purges the recycle bin past its
//! retention, removes old bulk-download archives, drops expired grants and long-dead share links,
//! and once a day sweeps storage objects no row points at. The worker runs it on a schedule, the
//! `TTL_EXPIRY` job and `GET /api/cron/expire` on demand; the Redis lock (same key as TS, so a
//! mixed TS/Rust deployment never overlaps) lets exactly one caller run at a time.

use chrono::{NaiveDateTime, TimeDelta, Utc};
use serde::Serialize;
use utoipa::ToSchema;

use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppResult};
use crate::files::lifecycle::hard_delete_files;
use crate::ids::new_uuid;
use crate::search::invalidate_user_search_cache;
use crate::storage::{KeyPrefix, Storage};

/// Soft-deleted files stay restorable from the recycle bin for this long (`TRASH_RETENTION_MS`).
pub const TRASH_RETENTION: TimeDelta = TimeDelta::days(30);
/// Bulk-download archives are removed from storage after this long.
const ARCHIVE_RETENTION: TimeDelta = TimeDelta::days(1);
/// Objects younger than this may belong to an upload still in flight.
const ORPHAN_GRACE: TimeDelta = TimeDelta::days(1);
/// Recycle-bin rows hard-deleted per round trip.
const PURGE_BATCH: i64 = 200;
/// Lock lifetime: a pass that dies keeps others out at most this long.
const LOCK_TTL_SECONDS: u64 = 15 * 60;
/// The orphan sweep runs at most once per this many seconds.
const ORPHAN_SWEEP_INTERVAL_SECONDS: u64 = 24 * 60 * 60;
/// Prefixes whose objects must be referenced by a row; archives are cleaned by age instead.
const SWEPT_PREFIXES: [KeyPrefix; 4] = [
    KeyPrefix::File,
    KeyPrefix::Derived,
    KeyPrefix::Thumbnail,
    KeyPrefix::Avatar,
];
/// Deletes the lock only while it still holds our token.
const RELEASE_LOCK: &str =
    r#"if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end"#;

/// The Redis keys of a pass; tests use their own so parallel runs never meet.
struct Keys<'a> {
    lock: &'a str,
    orphan_sweep: &'a str,
}

/// The keys `lib/maintenance.ts` uses.
const KEYS: Keys<'static> = Keys {
    lock: "maintenance:lock",
    orphan_sweep: "maintenance:orphan-sweep",
};

/// What one pass did (`MaintenanceReport`). `ran = false` means another caller held the lock.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceReport {
    /// This caller ran the pass.
    pub ran: bool,
    /// Files moved to the recycle bin because their TTL passed.
    pub expired: u64,
    /// Recycle-bin files permanently deleted.
    pub purged: u64,
    /// Bulk-download archives removed.
    pub archives_removed: u64,
    /// Expired grants and dead share links removed.
    pub shares_removed: u64,
    /// Unreferenced objects and stale multipart uploads removed.
    pub orphans_removed: u64,
}

/// Run every maintenance task once, unless another caller holds the lock (`runMaintenance`).
pub async fn run(ctx: &Ctx) -> AppResult<MaintenanceReport> {
    run_pass(ctx, &KEYS, Utc::now().naive_utc()).await
}

async fn run_pass(ctx: &Ctx, keys: &Keys<'_>, now: NaiveDateTime) -> AppResult<MaintenanceReport> {
    let token = new_uuid();
    let acquired: Option<String> = ::redis::cmd("SET")
        .arg(keys.lock)
        .arg(&token)
        .arg("NX")
        .arg("EX")
        .arg(LOCK_TTL_SECONDS)
        .query_async(&mut ctx.redis.conn())
        .await
        .map_err(AppError::internal)?;
    if acquired.is_none() {
        return Ok(MaintenanceReport::default());
    }

    let report = tasks(ctx, keys, now).await;
    let released: Result<i64, _> = ::redis::Script::new(RELEASE_LOCK)
        .key(keys.lock)
        .arg(&token)
        .invoke_async(&mut ctx.redis.conn())
        .await;
    if let Err(err) = released {
        tracing::warn!(error = %err, "failed to release the maintenance lock; it expires on its own");
    }
    report
}

/// The pass itself, in TS order. Archive cleanup and the orphan sweep only log their failures.
async fn tasks(ctx: &Ctx, keys: &Keys<'_>, now: NaiveDateTime) -> AppResult<MaintenanceReport> {
    let expired = expire_files(ctx, now).await?;
    let purged = purge_trash(ctx, now).await?;
    let archives_removed = cleanup_archives(&ctx.storage, now).await.unwrap_or_else(|err| {
        tracing::error!(error = ?err.source_error(), "archive cleanup failed");
        0
    });
    let shares_removed = cleanup_shares(ctx, now).await?;
    let orphans_removed = sweep_orphan_objects(ctx, keys, now).await.unwrap_or_else(|err| {
        tracing::error!(error = ?err.source_error(), "orphan sweep failed");
        0
    });
    if expired > 0 || purged > 0 || shares_removed > 0 {
        invalidate_user_search_cache(&ctx.redis).await?;
    }
    Ok(MaintenanceReport {
        ran: true,
        expired,
        purged,
        archives_removed,
        shares_removed,
        orphans_removed,
    })
}

/// Files whose TTL passed move to the recycle bin; their Drive copies follow (`expireFiles`).
async fn expire_files(ctx: &Ctx, now: NaiveDateTime) -> AppResult<u64> {
    let ids = sqlx::query_scalar!(
        r#"UPDATE file SET "deletedAt" = $1, "updatedAt" = $1
        WHERE "expiresAt" <= $1 AND "deletedAt" IS NULL RETURNING id"#,
        now
    )
    .fetch_all(&ctx.db)
    .await?;
    let refs: Vec<&str> = ids.iter().map(String::as_str).collect();
    drive::queue_sync_files(ctx, &refs).await;
    Ok(ids.len() as u64)
}

/// Drop time-limited grants past their expiry, and share links revoked or expired longer ago
/// than the recycle-bin retention (`cleanupShares`).
async fn cleanup_shares(ctx: &Ctx, now: NaiveDateTime) -> AppResult<u64> {
    let grants = sqlx::query!(r#"DELETE FROM file_permission WHERE "expiresAt" <= $1"#, now)
        .execute(&ctx.db)
        .await?
        .rows_affected();
    let group_grants = sqlx::query!(
        r#"DELETE FROM file_group_permission WHERE "expiresAt" <= $1"#,
        now
    )
    .execute(&ctx.db)
    .await?
    .rows_affected();
    let folder_grants = sqlx::query!(r#"DELETE FROM folder_permission WHERE "expiresAt" <= $1"#, now)
        .execute(&ctx.db)
        .await?
        .rows_affected();
    let cutoff = now - TRASH_RETENTION;
    let links = sqlx::query!(
        r#"DELETE FROM share_link WHERE "revokedAt" < $1 OR "expiresAt" < $1"#,
        cutoff
    )
    .execute(&ctx.db)
    .await?
    .rows_affected();
    Ok(grants + group_grants + folder_grants + links)
}

/// Hard-delete recycle-bin entries older than the retention window, in batches (`purgeTrash`).
/// A failed batch ends the purge; the next pass retries instead of spinning on the same rows.
async fn purge_trash(ctx: &Ctx, now: NaiveDateTime) -> AppResult<u64> {
    let cutoff = now - TRASH_RETENTION;
    let mut purged = 0;
    loop {
        let batch = sqlx::query_scalar!(
            r#"SELECT id FROM file WHERE "deletedAt" < $1 LIMIT $2"#,
            cutoff,
            PURGE_BATCH
        )
        .fetch_all(&ctx.db)
        .await?;
        if batch.is_empty() {
            break;
        }
        match hard_delete_files(ctx, &batch).await {
            Ok(count) => purged += count,
            Err(err) => {
                tracing::error!(error = ?err.source_error(), "failed to purge a trash batch");
                break;
            }
        }
        if i64::try_from(batch.len()).unwrap_or(i64::MAX) < PURGE_BATCH {
            break;
        }
    }
    Ok(purged)
}

/// Remove bulk-download ZIPs older than the retention window (`cleanupArchives`).
async fn cleanup_archives(storage: &Storage, now: NaiveDateTime) -> AppResult<u64> {
    let cutoff = (now - ARCHIVE_RETENTION).and_utc().timestamp();
    let mut removed = 0;
    let mut token = None;
    loop {
        let (keys, next) = list_page(storage, KeyPrefix::Archive, cutoff, token).await?;
        storage.remove_many(&keys).await?;
        removed += keys.len() as u64;
        match next {
            Some(next) => token = Some(next),
            None => return Ok(removed),
        }
    }
}

/// Remove objects no row references (crashed uploads, failed compensations, object deletes that
/// failed after their row went), then abort stale multipart uploads (`sweepOrphanObjects`). Runs
/// at most once a day; objects inside the grace window are never touched.
async fn sweep_orphan_objects(ctx: &Ctx, keys: &Keys<'_>, now: NaiveDateTime) -> AppResult<u64> {
    let due: Option<String> = ::redis::cmd("SET")
        .arg(keys.orphan_sweep)
        .arg(now.and_utc().to_rfc3339())
        .arg("NX")
        .arg("EX")
        .arg(ORPHAN_SWEEP_INTERVAL_SECONDS)
        .query_async(&mut ctx.redis.conn())
        .await
        .map_err(AppError::internal)?;
    if due.is_none() {
        return Ok(0);
    }

    let cutoff = (now - ORPHAN_GRACE).and_utc().timestamp();
    let mut removed = 0;
    for prefix in SWEPT_PREFIXES {
        let mut token = None;
        loop {
            let (listed, next) = list_page(&ctx.storage, prefix, cutoff, token).await?;
            let orphans = unreferenced_keys(ctx, listed).await?;
            ctx.storage.remove_many(&orphans).await?;
            removed += orphans.len() as u64;
            match next {
                Some(next) => token = Some(next),
                None => break,
            }
        }
    }
    // Stale multipart uploads hold storage but are not listed objects. Unlike TS this covers
    // every prefix; an archive upload that has been open for a day is just as dead.
    let grace = ORPHAN_GRACE.to_std().map_err(AppError::internal)?;
    removed += u64::from(ctx.storage.abort_stale_multipart(grace).await?);
    Ok(removed)
}

/// Of `keys`, those no file, file version, thumbnail or avatar points at (`unreferencedKeys`).
async fn unreferenced_keys(ctx: &Ctx, keys: Vec<String>) -> AppResult<Vec<String>> {
    if keys.is_empty() {
        return Ok(keys);
    }
    let used = sqlx::query_scalar!(
        r#"SELECT k AS "key!" FROM UNNEST($1::text[]) AS k
        WHERE EXISTS (SELECT 1 FROM file WHERE "objectKey" = k OR "thumbnailKey" = k)
           OR EXISTS (SELECT 1 FROM file_version WHERE "objectKey" = k)
           OR EXISTS (SELECT 1 FROM "user" WHERE "avatarKey" = k)"#,
        &keys
    )
    .fetch_all(&ctx.db)
    .await?;
    Ok(keys.into_iter().filter(|k| !used.contains(k)).collect())
}

/// One `ListObjectsV2` page (up to 1000 keys) under `prefix/`: the keys last modified before
/// `cutoff` (Unix seconds) and the continuation token, if there are more pages.
async fn list_page(
    storage: &Storage,
    prefix: KeyPrefix,
    cutoff: i64,
    token: Option<String>,
) -> AppResult<(Vec<String>, Option<String>)> {
    let page = storage
        .client()
        .list_objects_v2()
        .bucket(storage.bucket())
        .prefix(format!("{}/", prefix.as_str()))
        .set_continuation_token(token)
        .send()
        .await
        .map_err(AppError::internal)?;
    let keys = page
        .contents()
        .iter()
        .filter(|o| o.last_modified().is_some_and(|t| t.secs() < cutoff))
        .filter_map(|o| o.key().map(str::to_owned))
        .collect();
    let next = page
        .is_truncated()
        .unwrap_or(false)
        .then(|| page.next_continuation_token().map(str::to_owned))
        .flatten();
    Ok((keys, next))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use ::redis::AsyncCommands;

    use sqlx::PgPool;

    use super::*;
    use crate::ids::new_cuid;
    use crate::storage::build_object_key;

    /// A `Ctx` on the test database with a bucket of its own: the sweep lists whole prefixes.
    async fn ctx(db: &PgPool) -> Ctx {
        let base = crate::access::testing::ctx(db).await;
        let mut config = (*base.config).clone();
        config.minio.bucket = format!("test-{}", new_cuid());
        let storage = Storage::new(&config.minio);
        storage.ensure_bucket().await.unwrap();
        Ctx {
            config: Arc::new(config),
            storage,
            ..base
        }
    }

    async fn drop_bucket(ctx: &Ctx) {
        let (keys, _) = list_page(&ctx.storage, KeyPrefix::File, i64::MAX, None)
            .await
            .unwrap();
        ctx.storage.remove_many(&keys).await.unwrap();
        for prefix in [
            KeyPrefix::Derived,
            KeyPrefix::Archive,
            KeyPrefix::Thumbnail,
            KeyPrefix::Avatar,
        ] {
            let (keys, _) = list_page(&ctx.storage, prefix, i64::MAX, None).await.unwrap();
            ctx.storage.remove_many(&keys).await.unwrap();
        }
        ctx.storage
            .client()
            .delete_bucket()
            .bucket(ctx.storage.bucket())
            .send()
            .await
            .unwrap();
    }

    /// Fresh Redis keys for one test.
    fn keys() -> (String, String) {
        let id = new_cuid();
        (format!("test:{id}:lock"), format!("test:{id}:sweep"))
    }

    async fn put(ctx: &Ctx, prefix: KeyPrefix) -> String {
        let key = build_object_key(None, prefix, None).key;
        ctx.storage
            .put_stream(&key, &b"x"[..], Some(1), "application/octet-stream")
            .await
            .unwrap();
        key
    }

    async fn insert_file(
        db: &PgPool,
        object_key: &str,
        deleted_at: Option<NaiveDateTime>,
        expires_at: Option<NaiveDateTime>,
    ) -> String {
        let id = new_cuid();
        sqlx::query(
            r#"INSERT INTO file (id, "displayName", "objectKey", "mimeType", size, "updatedAt", "deletedAt", "expiresAt")
            VALUES ($1, 'f.txt', $2, 'text/plain', 1, now(), $3, $4)"#,
        )
        .bind(&id)
        .bind(object_key)
        .bind(deleted_at)
        .bind(expires_at)
        .execute(db)
        .await
        .unwrap();
        id
    }

    async fn exists(db: &PgPool, id: &str) -> bool {
        sqlx::query_scalar::<_, bool>("SELECT EXISTS (SELECT 1 FROM file WHERE id = $1)")
            .bind(id)
            .fetch_one(db)
            .await
            .unwrap()
    }

    /// A seeded fixture gives the numbers `runMaintenance` reports for it.
    #[sqlx::test(migrations = "../../migrations")]
    async fn a_pass_reports_what_ts_reports_for_the_same_fixture(db: PgPool) {
        let ctx = ctx(&db).await;
        let now = Utc::now().naive_utc();
        let day = TimeDelta::days(1);

        let expiring_key = put(&ctx, KeyPrefix::File).await;
        let expiring = insert_file(&db, &expiring_key, None, Some(now - day)).await;
        let live_key = put(&ctx, KeyPrefix::File).await;
        let live = insert_file(&db, &live_key, None, Some(now + TimeDelta::days(5))).await;
        let old_trash_key = put(&ctx, KeyPrefix::File).await;
        let old_trash = insert_file(&db, &old_trash_key, Some(now - TimeDelta::days(31)), None).await;
        let recent_trash_key = put(&ctx, KeyPrefix::File).await;
        let recent_trash = insert_file(&db, &recent_trash_key, Some(now - day), None).await;

        let user = new_cuid();
        sqlx::query(
            r#"INSERT INTO "user" (id, name, email, "emailVerified", role, "createdAt", "updatedAt")
            VALUES ($1, 'U', $1 || '@x.test', true, 'VIEWER', now(), now())"#,
        )
        .bind(&user)
        .execute(&db)
        .await
        .unwrap();
        // One expired grant, one still valid (on another file: one grant per user and file).
        for (expires_at, file_id) in [(now - day, &live), (now + TimeDelta::days(5), &recent_trash)] {
            sqlx::query(
                r#"INSERT INTO file_permission (id, "fileId", "userId", role, "updatedAt", "expiresAt")
                VALUES ($1, $2, $3, 'VIEWER', now(), $4)"#,
            )
            .bind(new_cuid())
            .bind(file_id)
            .bind(&user)
            .bind(expires_at)
            .execute(&db)
            .await
            .unwrap();
        }
        for revoked_at in [now - TimeDelta::days(31), now - day] {
            sqlx::query(
                r#"INSERT INTO share_link (id, token, "fileId", "createdById", "revokedAt")
                VALUES ($1, $1, $2, $3, $4)"#,
            )
            .bind(new_cuid())
            .bind(&live)
            .bind(&user)
            .bind(revoked_at)
            .execute(&db)
            .await
            .unwrap();
        }
        let orphan = put(&ctx, KeyPrefix::Derived).await;
        let archive = put(&ctx, KeyPrefix::Archive).await;

        // Two days on, every object is past the archive retention and the orphan grace.
        let (lock, sweep) = keys();
        let keys = Keys {
            lock: &lock,
            orphan_sweep: &sweep,
        };
        let report = run_pass(&ctx, &keys, now + TimeDelta::days(2)).await.unwrap();
        assert_eq!(
            report,
            MaintenanceReport {
                ran: true,
                expired: 1,
                purged: 1,
                archives_removed: 1,
                shares_removed: 2,
                orphans_removed: 1,
            }
        );
        assert!(exists(&db, &expiring).await && exists(&db, &recent_trash).await && exists(&db, &live).await);
        assert!(!exists(&db, &old_trash).await);
        assert!(ctx.storage.stat(&old_trash_key).await.unwrap().is_none());
        assert!(ctx.storage.stat(&orphan).await.unwrap().is_none());
        assert!(ctx.storage.stat(&archive).await.unwrap().is_none());
        assert!(ctx.storage.stat(&live_key).await.unwrap().is_some());

        // The sweep is daily: a second pass finds nothing left and does not sweep again.
        let again = run_pass(&ctx, &keys, now + TimeDelta::days(2)).await.unwrap();
        assert_eq!(
            again,
            MaintenanceReport {
                ran: true,
                ..MaintenanceReport::default()
            }
        );

        let mut conn = ctx.redis.conn();
        let _: () = conn.del(&[&lock, &sweep]).await.unwrap();
        drop_bucket(&ctx).await;
    }

    /// Two callers at once (two workers started together): exactly one runs the pass, and the
    /// lock is released afterwards.
    #[sqlx::test(migrations = "../../migrations")]
    async fn concurrent_callers_run_one_pass(db: PgPool) {
        let ctx = ctx(&db).await;
        let (lock, sweep) = keys();
        let keys = Keys {
            lock: &lock,
            orphan_sweep: &sweep,
        };
        let now = Utc::now().naive_utc();
        let (a, b) = tokio::join!(run_pass(&ctx, &keys, now), run_pass(&ctx, &keys, now));
        let ran = [a.unwrap().ran, b.unwrap().ran];
        assert_eq!(ran.iter().filter(|r| **r).count(), 1, "{ran:?}");

        let mut conn = ctx.redis.conn();
        let held: Option<String> = conn.get(&lock).await.unwrap();
        assert_eq!(held, None);
        assert!(run_pass(&ctx, &keys, now).await.unwrap().ran);
        let _: () = conn.del(&sweep).await.unwrap();
        drop_bucket(&ctx).await;
    }

    /// A lock held by someone else is never released by us.
    #[sqlx::test(migrations = "../../migrations")]
    async fn a_held_lock_is_left_alone(db: PgPool) {
        let ctx = ctx(&db).await;
        let (lock, sweep) = keys();
        let keys = Keys {
            lock: &lock,
            orphan_sweep: &sweep,
        };
        let mut conn = ctx.redis.conn();
        let _: () = conn.set_ex(&lock, "other", 60).await.unwrap();
        let report = run_pass(&ctx, &keys, Utc::now().naive_utc()).await.unwrap();
        assert!(!report.ran);
        let held: Option<String> = conn.get(&lock).await.unwrap();
        assert_eq!(held.as_deref(), Some("other"));
        let _: () = conn.del(&lock).await.unwrap();
        drop_bucket(&ctx).await;
    }
}
