//! `VIRUS_SCAN` jobs (R11.2; port of `lib/scan-job.ts#scanObject`).
//!
//! The verdict is keyed by `objectKey`, not by row id: it lands on whichever row holds the
//! binary when the scan finishes (`file`, else `file_version`), so a replace, restore or promote
//! that races the scan never loses it. `INFECTED` alerts the superadmins, owner and uploader and
//! is audited; `CLEAN` and `SKIPPED` release the thumbnail and Drive push that waited for it.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use anticloud_core::audit::{self, AuditAction, AuditEntry, AuditTarget};
use anticloud_core::clamav::{self, ClamdConfig, ScanVerdict};
use anticloud_core::config::Config;
use anticloud_core::content::queue_thumbnail;
use anticloud_core::ctx::Ctx;
use anticloud_core::drive;
use anticloud_core::files::meta::bust_file_meta;
use anticloud_core::model::ScanStatus;
use anticloud_core::notify::{NotificationKind, NotifyInput, notify};
use anticloud_core::scan::{ScanPhase, set_scan_phase};
use anticloud_core::search::invalidate_user_search_cache;
use anyhow::anyhow;
use chrono::Utc;
use serde_json::json;

/// How long the clamd engine/database version is reused before asking again.
const ENGINE_TTL: Duration = Duration::from_hours(1);

/// The last clamd version read and when.
static ENGINE: Mutex<Option<(String, Instant)>> = Mutex::new(None);

/// Which table held the binary when the verdict was written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Holder {
    File,
    Version,
}

impl Holder {
    const fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Version => "version",
        }
    }
}

/// The row that holds the binary when its scan starts.
struct Held {
    size: i64,
    scan_status: Option<ScanStatus>,
}

/// A verdict as stored on the row.
struct Verdict {
    status: ScanStatus,
    signature: Option<String>,
    engine: Option<String>,
}

/// clamd settings, when scanning is configured.
fn clamd(config: &Config) -> Option<ClamdConfig> {
    Some(ClamdConfig {
        host: config.clamav_host.clone()?,
        port: config.clamav_port,
        idle_timeout: Duration::from_millis(config.clamav_timeout_ms),
        scan_timeout: Duration::from_millis(config.clamav_scan_timeout_ms),
    })
}

/// Scan one stored binary and record the verdict on its current holder. Returns
/// `{ objectKey, scanStatus, signature, target }`, or `{ skipped: "deleted" }` when the content
/// is gone. Any error on the last attempt marks the content `FAILED`, then fails the job.
pub async fn scan_object(
    ctx: &Ctx,
    object_key: &str,
    last_attempt: bool,
) -> anyhow::Result<serde_json::Value> {
    set_scan_phase(&ctx.redis, object_key, Some(ScanPhase::Scanning)).await;
    match scan(ctx, object_key).await {
        Ok(result) => Ok(result),
        Err(err) => {
            if last_attempt && let Err(mark) = mark_failed(ctx, object_key).await {
                tracing::error!(error = %mark, "failed to mark the scan FAILED");
            }
            let phase = (!last_attempt).then_some(ScanPhase::Retrying);
            set_scan_phase(&ctx.redis, object_key, phase).await;
            Err(err)
        }
    }
}

async fn scan(ctx: &Ctx, object_key: &str) -> anyhow::Result<serde_json::Value> {
    let Some(held) = holder(ctx, object_key).await? else {
        if ctx.storage.stat(object_key).await?.is_some() {
            return Err(anyhow!(
                "Scan target has no holder row yet (content swap in progress)"
            ));
        }
        set_scan_phase(&ctx.redis, object_key, None).await;
        return Ok(json!({ "skipped": "deleted" }));
    };

    let max = ctx.config.clamav_max_scan_mb.saturating_mul(1024 * 1024);
    let verdict = if u64::try_from(held.size).unwrap_or(0) > max {
        Verdict {
            status: ScanStatus::Skipped,
            signature: None,
            engine: None,
        }
    } else {
        let config = clamd(&ctx.config).ok_or_else(|| anyhow!("Antivirus scanning is not configured"))?;
        let mut source = ctx.storage.get_stream(object_key, None).await?.into_async_read();
        let result = clamav::scan_stream(&config, &mut source).await?;
        let engine = engine_version(&config).await;
        match result {
            ScanVerdict::Clean => Verdict {
                status: ScanStatus::Clean,
                signature: None,
                engine,
            },
            ScanVerdict::Infected(signature) => Verdict {
                status: ScanStatus::Infected,
                signature: Some(signature),
                engine,
            },
            ScanVerdict::TooLarge => Verdict {
                status: ScanStatus::Skipped,
                signature: None,
                engine,
            },
        }
    };

    // Skipped content was not scanned, so it cannot lift an earlier block: a rescan may meet a
    // lower size limit than the scan that flagged the file.
    if verdict.status == ScanStatus::Skipped && held.scan_status == Some(ScanStatus::Infected) {
        set_scan_phase(&ctx.redis, object_key, None).await;
        return Ok(json!({ "skipped": "too large to rescan, still blocked" }));
    }

    let target = write_verdict(ctx, object_key, &verdict).await?;
    set_scan_phase(&ctx.redis, object_key, None).await;
    match target {
        Some(Holder::File) => after_file_verdict(ctx, object_key, &verdict).await?,
        Some(Holder::Version) if verdict.status == ScanStatus::Infected => {
            after_infected_version(ctx, object_key, &verdict).await?;
        }
        _ => {}
    }
    Ok(json!({
        "objectKey": object_key,
        "scanStatus": verdict.status,
        "signature": verdict.signature,
        "target": target.map(Holder::as_str),
    }))
}

/// clamd's version for `scanEngine`, cached for an hour; a stale value beats none.
async fn engine_version(config: &ClamdConfig) -> Option<String> {
    let cached = ENGINE.lock().ok().and_then(|guard| guard.clone());
    if let Some((value, at)) = &cached
        && at.elapsed() < ENGINE_TTL
    {
        return Some(value.clone());
    }
    match clamav::version(config).await {
        Ok(value) => {
            if let Ok(mut guard) = ENGINE.lock() {
                *guard = Some((value.clone(), Instant::now()));
            }
            Some(value)
        }
        Err(err) => {
            tracing::error!(error = %err, "failed to read the clamd version");
            cached.map(|(value, _)| value)
        }
    }
}

/// Size and status of the content, from the row that holds `object_key` now.
async fn holder(ctx: &Ctx, object_key: &str) -> anyhow::Result<Option<Held>> {
    let file = sqlx::query_as!(
        Held,
        r#"SELECT size, "scanStatus" AS "scan_status: ScanStatus" FROM file WHERE "objectKey" = $1"#,
        object_key
    )
    .fetch_optional(&ctx.db)
    .await?;
    if file.is_some() {
        return Ok(file);
    }
    Ok(sqlx::query_as!(
        Held,
        r#"SELECT size, "scanStatus" AS "scan_status: ScanStatus" FROM file_version WHERE "objectKey" = $1"#,
        object_key
    )
    .fetch_optional(&ctx.db)
    .await?)
}

/// Write the verdict on the holder of `object_key`: `file` first, else `file_version`.
async fn write_verdict(ctx: &Ctx, object_key: &str, verdict: &Verdict) -> anyhow::Result<Option<Holder>> {
    let now = Utc::now().naive_utc();
    let file = sqlx::query!(
        r#"UPDATE file SET "scanStatus" = $2, "scanSignature" = $3, "scanEngine" = $4, "scannedAt" = $5,
            "updatedAt" = $5
        WHERE "objectKey" = $1"#,
        object_key,
        verdict.status as ScanStatus,
        verdict.signature,
        verdict.engine,
        now
    )
    .execute(&ctx.db)
    .await?;
    if file.rows_affected() > 0 {
        return Ok(Some(Holder::File));
    }
    let version = sqlx::query!(
        r#"UPDATE file_version SET "scanStatus" = $2, "scanSignature" = $3, "scanEngine" = $4, "scannedAt" = $5
        WHERE "objectKey" = $1"#,
        object_key,
        verdict.status as ScanStatus,
        verdict.signature,
        verdict.engine,
        now
    )
    .execute(&ctx.db)
    .await?;
    Ok((version.rows_affected() > 0).then_some(Holder::Version))
}

/// Record that the last attempt failed. Only a pending or never-scanned row moves to `FAILED`,
/// so a duplicate job never downgrades an existing verdict (an `INFECTED` row stays blocked).
async fn mark_failed(ctx: &Ctx, object_key: &str) -> anyhow::Result<()> {
    let now = Utc::now().naive_utc();
    let file = sqlx::query!(
        r#"UPDATE file SET "scanStatus" = 'FAILED', "scannedAt" = $2, "updatedAt" = $2
        WHERE "objectKey" = $1 AND ("scanStatus" = 'PENDING' OR "scanStatus" IS NULL)"#,
        object_key,
        now
    )
    .execute(&ctx.db)
    .await?;
    if file.rows_affected() == 0 {
        sqlx::query!(
            r#"UPDATE file_version SET "scanStatus" = 'FAILED', "scannedAt" = $2
            WHERE "objectKey" = $1 AND ("scanStatus" = 'PENDING' OR "scanStatus" IS NULL)"#,
            object_key,
            now
        )
        .execute(&ctx.db)
        .await?;
        return Ok(());
    }
    // Search results cache the scan badge for minutes; drop them.
    if let Err(err) = invalidate_user_search_cache(&ctx.redis).await {
        tracing::warn!(error = %err, "failed to bust the search cache");
    }
    Ok(())
}

/// Side effects of a verdict on a live file: refresh cached metadata, alert on `INFECTED`, and
/// release the jobs that waited for a scan on `CLEAN` / `SKIPPED`. Follow-ups are best-effort.
async fn after_file_verdict(ctx: &Ctx, object_key: &str, verdict: &Verdict) -> anyhow::Result<()> {
    let Some(file) = sqlx::query!(
        r#"SELECT id, "displayName" AS display_name, "mimeType" AS mime_type, size, "ownerId" AS owner_id,
            "contentUploadedById" AS uploader_id
        FROM file WHERE "objectKey" = $1"#,
        object_key
    )
    .fetch_optional(&ctx.db)
    .await?
    else {
        return Ok(());
    };

    bust_file_meta(&ctx.redis, &file.id).await;
    if let Err(err) = invalidate_user_search_cache(&ctx.redis).await {
        tracing::warn!(error = %err, "failed to bust the search cache");
    }

    match verdict.status {
        ScanStatus::Infected => {
            let subject = format!("\"{}\"", file.display_name);
            let people = file.uploader_id.into_iter().chain(file.owner_id);
            alert_infected(ctx, &file.id, &subject, None, people, object_key, verdict).await?;
        }
        ScanStatus::Clean | ScanStatus::Skipped => {
            let size = u64::try_from(file.size).unwrap_or(0);
            if let Err(err) = queue_thumbnail(ctx, &file.id, &file.mime_type, size, &file.display_name).await
            {
                tracing::error!(error = %err, "release follow-up failed: thumbnail");
            }
            drive::queue_sync_files(ctx, &[&file.id]).await;
        }
        ScanStatus::Pending | ScanStatus::Failed => {}
    }
    Ok(())
}

/// Alert on malware found in an older version of a file: only that version is blocked.
async fn after_infected_version(ctx: &Ctx, object_key: &str, verdict: &Verdict) -> anyhow::Result<()> {
    let Some(held) = sqlx::query!(
        r#"SELECT f.id, f."displayName" AS display_name, f."ownerId" AS owner_id, v.version,
            v."uploadedById" AS uploader_id
        FROM file_version v JOIN file f ON f.id = v."fileId" WHERE v."objectKey" = $1"#,
        object_key
    )
    .fetch_optional(&ctx.db)
    .await?
    else {
        return Ok(());
    };
    let subject = format!("Version {} of \"{}\"", held.version, held.display_name);
    let people = held.uploader_id.into_iter().chain(held.owner_id);
    let version = Some(held.version);
    alert_infected(ctx, &held.id, &subject, version, people, object_key, verdict).await
}

/// Tell the superadmins, the uploader and the owner that content was blocked, and audit it.
async fn alert_infected(
    ctx: &Ctx,
    file_id: &str,
    subject: &str,
    version: Option<i32>,
    people: impl Iterator<Item = String>,
    object_key: &str,
    verdict: &Verdict,
) -> anyhow::Result<()> {
    let mut recipients =
        sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE role = 'SUPERADMIN' AND "disabledAt" IS NULL"#)
            .fetch_all(&ctx.db)
            .await?;
    recipients.extend(people);
    let signature = verdict.signature.as_deref().unwrap_or("unknown signature");
    let message = format!("{subject} was flagged by the antivirus scanner ({signature}) and blocked.");
    let input = NotifyInput {
        kind: NotificationKind::Security,
        message: &message,
        file_id: Some(file_id),
    };
    if let Err(err) = notify(&ctx.db, &ctx.redis, &recipients, &input).await {
        tracing::error!(error = %err, "infected follow-up failed: notify");
    }
    let mut metadata = json!({
        "signature": verdict.signature,
        "objectKey": object_key,
        "scanEngine": verdict.engine,
    });
    if let Some(version) = version {
        metadata["version"] = json!(version);
    }
    audit::record(
        &ctx.db,
        AuditEntry::new(AuditAction::FileScanInfected)
            .target(AuditTarget::File, file_id)
            .metadata(metadata),
    )
    .await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use ::redis::AsyncCommands;
    use anticloud_core::model::{Role, Visibility};
    use anticloud_core::scan::{ScanBlock, ScanPolicy, ScannedContent, get_scan_phase, scan_block};
    use sqlx::PgPool;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;
    use crate::test_support::{NewFile, drop_bucket, insert_file, insert_user, put, test_ctx};

    /// The EICAR anti-malware test string (harmless by design).
    const EICAR: &[u8] = br"X5O!P%@AP[4\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
    const SIGNATURE: &str = "Win.Test.EICAR_HDB-1";

    /// A fake clamd (the R11.1 pattern): answers `zVERSION`, and `zINSTREAM` with `FOUND` when the
    /// streamed bytes contain the EICAR string, `OK` otherwise. Returns its port.
    async fn fake_clamd() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                tokio::spawn(async move {
                    let mut command = Vec::new();
                    loop {
                        let byte = socket.read_u8().await.unwrap();
                        if byte == 0 {
                            break;
                        }
                        command.push(byte);
                    }
                    let reply = if command == b"zVERSION" {
                        "ClamAV 1.4.1/27490/Fake".to_owned()
                    } else {
                        let mut content = Vec::new();
                        loop {
                            let len = socket.read_u32().await.unwrap() as usize;
                            if len == 0 {
                                break;
                            }
                            let mut frame = vec![0; len];
                            socket.read_exact(&mut frame).await.unwrap();
                            content.extend(frame);
                        }
                        if content.windows(EICAR.len()).any(|w| w == EICAR) {
                            format!("stream: {SIGNATURE} FOUND")
                        } else {
                            "stream: OK".to_owned()
                        }
                    };
                    socket.write_all(reply.as_bytes()).await.unwrap();
                    socket.write_all(b"\0").await.unwrap();
                });
            }
        });
        port
    }

    async fn scanner_ctx(db: PgPool, port: u16) -> Ctx {
        test_ctx(
            db,
            &[("CLAMAV_HOST", "127.0.0.1"), ("CLAMAV_PORT", &port.to_string())],
        )
        .await
    }

    async fn status(db: &PgPool, file_id: &str) -> (Option<ScanStatus>, Option<String>, Option<String>) {
        let row = sqlx::query!(
            r#"SELECT "scanStatus" AS "status: ScanStatus", "scanSignature" AS signature, "scanEngine" AS engine
            FROM file WHERE id = $1"#,
            file_id
        )
        .fetch_one(db)
        .await
        .unwrap();
        (row.status, row.signature, row.engine)
    }

    /// Drop the job ids the producers pushed onto the shared `job:*` lanes.
    async fn forget_jobs(ctx: &Ctx) {
        let ids = sqlx::query_scalar!("SELECT id FROM job")
            .fetch_all(&ctx.db)
            .await
            .unwrap();
        let mut conn = ctx.redis.conn();
        for id in ids {
            let _: i64 = conn.lrem("job:queue", 0, &id).await.unwrap();
            let _: i64 = conn.lrem("job:scan:queue", 0, &id).await.unwrap();
        }
    }

    fn new_file<'a>(owner: &'a str, key: &'a str, mime: &'a str, size: i64) -> NewFile<'a> {
        NewFile {
            owner_id: Some(owner),
            display_name: "sample.png",
            mime_type: mime,
            object_key: key,
            size,
            scan_status: Some(ScanStatus::Pending),
            visibility: Visibility::Private,
        }
    }

    /// EICAR → `INFECTED` with its signature, blocked for everyone (superadmins included), the
    /// owner and superadmins alerted, the verdict audited.
    #[sqlx::test(migrations = "../../migrations")]
    async fn eicar_is_flagged_alerted_and_audited(db: PgPool) {
        let ctx = scanner_ctx(db.clone(), fake_clamd().await).await;
        let owner = insert_user(&db, Role::Viewer).await;
        let admin = insert_user(&db, Role::Superadmin).await;
        let key = put(&ctx.storage, EICAR, "text/plain").await;
        let file = insert_file(
            &db,
            &new_file(&owner, &key, "text/plain", i64::try_from(EICAR.len()).unwrap()),
        )
        .await;

        let result = scan_object(&ctx, &key, false).await.unwrap();
        assert_eq!(result["scanStatus"], "INFECTED");
        assert_eq!(result["target"], "file");
        let (status, signature, engine) = status(&db, &file).await;
        assert_eq!(status, Some(ScanStatus::Infected));
        assert_eq!(signature.as_deref(), Some(SIGNATURE));
        assert_eq!(engine.as_deref(), Some("ClamAV 1.4.1/27490/Fake"));

        let policy = ScanPolicy::from(&*ctx.config);
        let content = ScannedContent {
            scan_status: status,
            uploader_id: Some(&owner),
        };
        for viewer in [Some(owner.as_str()), Some(admin.as_str()), None] {
            assert_eq!(scan_block(policy, content, viewer), Some(ScanBlock::Infected));
        }

        let alerted = sqlx::query_scalar!(
            r#"SELECT "userId" FROM notification WHERE type = 'SECURITY' AND "fileId" = $1 ORDER BY "userId""#,
            file
        )
        .fetch_all(&db)
        .await
        .unwrap();
        let mut expected = vec![owner.clone(), admin.clone()];
        expected.sort();
        assert_eq!(alerted, expected);
        let audited = sqlx::query_scalar!(
            r#"SELECT metadata->>'signature' FROM audit_log WHERE action = 'file.scan.infected' AND "targetId" = $1"#,
            file
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(audited.as_deref(), Some(SIGNATURE));
        assert_eq!(get_scan_phase(&ctx.redis, &key).await, ScanPhase::Queued);
        drop_bucket(&ctx.storage).await;
    }

    /// Clean content becomes `CLEAN` and its deferred thumbnail is queued.
    #[sqlx::test(migrations = "../../migrations")]
    async fn clean_content_releases_its_thumbnail(db: PgPool) {
        let ctx = scanner_ctx(db.clone(), fake_clamd().await).await;
        let owner = insert_user(&db, Role::Viewer).await;
        let key = put(&ctx.storage, b"plain bytes", "image/png").await;
        let file = insert_file(&db, &new_file(&owner, &key, "image/png", 11)).await;

        scan_object(&ctx, &key, false).await.unwrap();
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Clean));
        let queued = sqlx::query_scalar!(r#"SELECT payload->>'fileId' FROM job WHERE type = 'THUMBNAIL'"#)
            .fetch_all(&db)
            .await
            .unwrap();
        assert_eq!(queued, [Some(file)]);
        forget_jobs(&ctx).await;
        drop_bucket(&ctx.storage).await;
    }

    /// A replace that lands during the scan moved the scanned key to a version row: the verdict
    /// follows the key, and the file's new content keeps its own status.
    #[sqlx::test(migrations = "../../migrations")]
    async fn a_replace_during_the_scan_records_the_verdict_on_the_new_holder(db: PgPool) {
        let ctx = scanner_ctx(db.clone(), fake_clamd().await).await;
        let owner = insert_user(&db, Role::Viewer).await;
        let old_key = put(&ctx.storage, EICAR, "text/plain").await;
        let new_key = put(&ctx.storage, b"new", "text/plain").await;
        let file = insert_file(&db, &new_file(&owner, &new_key, "text/plain", 3)).await;
        sqlx::query!(
            r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "scanStatus", "uploadedAt")
            VALUES ($1, $2, 1, $3, 'text/plain', $4, 'PENDING', now())"#,
            anticloud_core::ids::new_cuid(),
            file,
            old_key,
            i64::try_from(EICAR.len()).unwrap()
        )
        .execute(&db)
        .await
        .unwrap();

        let result = scan_object(&ctx, &old_key, false).await.unwrap();
        assert_eq!(result["target"], "version");
        let version = sqlx::query_scalar!(
            r#"SELECT "scanStatus" AS "status: ScanStatus" FROM file_version WHERE "objectKey" = $1"#,
            old_key
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(version, Some(ScanStatus::Infected));
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Pending));
        let told: Vec<String> = sqlx::query_scalar(r#"SELECT message FROM notification WHERE "userId" = $1"#)
            .bind(&owner)
            .fetch_all(&db)
            .await
            .unwrap();
        assert!(
            told.len() == 1 && told[0].starts_with("Version 1 of "),
            "{told:?}"
        );
        drop_bucket(&ctx.storage).await;
    }

    /// No holder: retry while the object exists (a swap is in flight), skip once it is gone.
    #[sqlx::test(migrations = "../../migrations")]
    async fn a_key_without_a_holder_retries_or_skips(db: PgPool) {
        let ctx = scanner_ctx(db, fake_clamd().await).await;
        let key = put(&ctx.storage, b"x", "text/plain").await;
        let err = scan_object(&ctx, &key, false).await.unwrap_err();
        assert!(err.to_string().contains("no holder row"), "{err}");
        assert_eq!(get_scan_phase(&ctx.redis, &key).await, ScanPhase::Retrying);

        ctx.storage.remove(&key).await.unwrap();
        let skipped = scan_object(&ctx, &key, false).await.unwrap();
        assert_eq!(skipped, json!({ "skipped": "deleted" }));
        assert_eq!(get_scan_phase(&ctx.redis, &key).await, ScanPhase::Queued);
        drop_bucket(&ctx.storage).await;
    }

    /// Content over `CLAMAV_MAX_SCAN_MB` is `SKIPPED` without contacting clamd.
    #[sqlx::test(migrations = "../../migrations")]
    async fn oversized_content_is_skipped(db: PgPool) {
        let ctx = test_ctx(
            db.clone(),
            &[
                ("CLAMAV_HOST", "127.0.0.1"),
                ("CLAMAV_PORT", "1"),
                ("CLAMAV_MAX_SCAN_MB", "1"),
            ],
        )
        .await;
        let owner = insert_user(&db, Role::Viewer).await;
        let key = put(&ctx.storage, b"x", "application/octet-stream").await;
        let file = insert_file(
            &db,
            &new_file(&owner, &key, "application/octet-stream", 2 * 1024 * 1024),
        )
        .await;
        scan_object(&ctx, &key, false).await.unwrap();
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Skipped));

        // A rescan that skips the content keeps an earlier block.
        sqlx::query!(r#"UPDATE file SET "scanStatus" = 'INFECTED' WHERE id = $1"#, file)
            .execute(&db)
            .await
            .unwrap();
        scan_object(&ctx, &key, false).await.unwrap();
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Infected));
        forget_jobs(&ctx).await;
        drop_bucket(&ctx.storage).await;
    }

    /// clamd down: an early attempt keeps `PENDING` (phase "retrying"); the last one records
    /// `FAILED`, which never overwrites an existing verdict.
    #[sqlx::test(migrations = "../../migrations")]
    async fn the_last_failed_attempt_marks_the_content_failed(db: PgPool) {
        let ctx = test_ctx(db.clone(), &[("CLAMAV_HOST", "127.0.0.1"), ("CLAMAV_PORT", "1")]).await;
        let owner = insert_user(&db, Role::Viewer).await;
        let key = put(&ctx.storage, b"x", "text/plain").await;
        let file = insert_file(&db, &new_file(&owner, &key, "text/plain", 1)).await;

        scan_object(&ctx, &key, false).await.unwrap_err();
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Pending));
        assert_eq!(get_scan_phase(&ctx.redis, &key).await, ScanPhase::Retrying);

        scan_object(&ctx, &key, true).await.unwrap_err();
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Failed));
        assert_eq!(get_scan_phase(&ctx.redis, &key).await, ScanPhase::Queued);

        sqlx::query!(r#"UPDATE file SET "scanStatus" = 'INFECTED' WHERE id = $1"#, file)
            .execute(&db)
            .await
            .unwrap();
        scan_object(&ctx, &key, true).await.unwrap_err();
        assert_eq!(status(&db, &file).await.0, Some(ScanStatus::Infected));
        drop_bucket(&ctx.storage).await;
    }
}
