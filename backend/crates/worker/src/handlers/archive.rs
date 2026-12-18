//! `BULK_ARCHIVE` jobs (R10.2; port of `worker.ts#buildBulkArchive`).
//!
//! A ZIP of the requested files the requester may still read is streamed straight into an
//! `archives/` object through an in-memory pipe: the ZIP writer fills one end while the
//! multipart upload drains the other. Entries are stored (level 0, like archiver's
//! `zlib.level = 0`: stored blobs are usually compressed already), names are de-duplicated with
//! `ZipNamer`, and `manifest.txt` lists every requested file as INCLUDED or EXCLUDED with the
//! TS reasons. Each attempt writes a fresh key and removes it on failure, so retries stay
//! idempotent; a worker killed mid-archive leaves only an unfinished multipart upload, which
//! never becomes an object.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use anticloud_core::access::{AccessUser, filter_accessible};
use anticloud_core::ctx::Ctx;
use anticloud_core::model::{ScanStatus, User};
use anticloud_core::notify::{NotificationKind, NotifyInput, notify};
use anticloud_core::scan::{ScanBlock, ScanPolicy, ScannedContent, scan_block};
use anticloud_core::storage::{KeyPrefix, build_object_key};
use anticloud_core::zip::ZipNamer;
use async_zip::base::write::ZipFileWriter;
use async_zip::{Compression, ZipDateTime, ZipDateTimeBuilder, ZipEntryBuilder};
use chrono::{Datelike, Timelike, Utc};
use serde_json::json;
use tokio::io::{AsyncWriteExt, DuplexStream};
use tokio_util::compat::FuturesAsyncWriteCompatExt;

/// Buffer of the pipe between the ZIP writer and the upload.
const PIPE_BUFFER: usize = 256 * 1024;

/// The facts the archive needs about one requested file.
struct ArchiveFile {
    display_name: String,
    object_key: String,
    scan_status: Option<ScanStatus>,
    uploader_id: Option<String>,
}

/// Inputs of one archive run.
struct Request<'a> {
    file_ids: &'a [String],
    user_id: &'a str,
    files: HashMap<String, ArchiveFile>,
    permitted: HashSet<String>,
    policy: ScanPolicy,
}

/// Build the archive and return `{ success, archiveKey, downloadUrl }`.
pub async fn build_bulk_archive(
    ctx: &Ctx,
    job_id: &str,
    file_ids: &[String],
    user_id: &str,
) -> anyhow::Result<serde_json::Value> {
    let requester = User::find(&ctx.db, user_id).await?;
    let permitted = match &requester {
        Some(user) => {
            let access = AccessUser {
                id: &user.id,
                role: user.role,
            };
            filter_accessible(&ctx.db, Some(access), file_ids).await?
        }
        None => HashSet::new(),
    };
    let files = sqlx::query!(
        r#"SELECT id, "displayName" AS display_name, "objectKey" AS object_key,
            "scanStatus" AS "scan_status: ScanStatus", "contentUploadedById" AS content_uploaded_by_id,
            "ownerId" AS owner_id
        FROM file WHERE id = ANY($1)"#,
        file_ids,
    )
    .fetch_all(&ctx.db)
    .await?
    .into_iter()
    .map(|row| {
        let file = ArchiveFile {
            display_name: row.display_name,
            object_key: row.object_key,
            scan_status: row.scan_status,
            uploader_id: row.content_uploaded_by_id.or(row.owner_id),
        };
        (row.id, file)
    })
    .collect();
    let request = Request {
        file_ids,
        user_id,
        files,
        permitted,
        policy: ScanPolicy::from(ctx.config.as_ref()),
    };

    let target = build_object_key(None, KeyPrefix::Archive, None);
    let (zip_end, upload_end) = tokio::io::duplex(PIPE_BUFFER);
    // The first error drops the other side: a failed upload breaks the pipe, and a failed ZIP
    // drops the unfinished upload (which aborts its multipart upload).
    // Boxed: the ZIP writer state is large and would bloat every caller's future.
    let built = tokio::try_join!(Box::pin(write_archive(ctx, zip_end, &request)), async {
        ctx.storage
            .put_stream(&target.key, upload_end, None, "application/zip")
            .await
            .map_err(anyhow::Error::from)
    },);
    let included = match built {
        Ok((included, _stored)) => included,
        Err(err) => {
            if let Err(cleanup) = ctx.storage.remove(&target.key).await {
                tracing::warn!(key = %target.key, error = %cleanup, "failed to remove partial archive");
            }
            return Err(err);
        }
    };

    let message = format!("Your ZIP archive of {included} file(s) is ready to download from the jobs panel.");
    let input = NotifyInput {
        kind: NotificationKind::Job,
        message: &message,
        file_id: None,
    };
    if let Err(err) = notify(&ctx.db, &ctx.redis, [user_id], &input).await {
        tracing::warn!(error = %err, "failed to notify about a finished archive");
    }

    // Served back through the app (auth-checked) rather than a presigned storage URL: the
    // storage endpoint is usually an internal host.
    Ok(json!({
        "success": true,
        "archiveKey": target.key,
        "downloadUrl": format!("/api/jobs/{job_id}/download"),
    }))
}

/// Write every permitted, servable file plus `manifest.txt` into `sink`; returns how many files
/// were included. Only opening an object is forgiven ("Storage error"); a failure mid-copy
/// fails the archive, as in TS.
async fn write_archive(ctx: &Ctx, sink: DuplexStream, request: &Request<'_>) -> anyhow::Result<usize> {
    let mut zip = ZipFileWriter::with_tokio(sink);
    let mut names = ZipNamer::new();
    let modified = zip_now();
    let mut manifest = String::from("Bulk Download Manifest\n\n");
    let mut included = 0;

    for id in request.file_ids {
        let Some(file) = request.files.get(id) else {
            writeln!(manifest, "[EXCLUDED] ID {id}: File not found")?;
            continue;
        };
        let name = &file.display_name;
        if !request.permitted.contains(id) {
            writeln!(manifest, "[EXCLUDED] {name}: Access denied")?;
            continue;
        }
        let content = ScannedContent {
            scan_status: file.scan_status,
            uploader_id: file.uploader_id.as_deref(),
        };
        match scan_block(request.policy, content, Some(request.user_id)) {
            Some(ScanBlock::Infected) => {
                writeln!(manifest, "[EXCLUDED] {name}: Blocked by antivirus")?;
                continue;
            }
            Some(ScanBlock::ScanPending) => {
                writeln!(manifest, "[EXCLUDED] {name}: Awaiting virus scan")?;
                continue;
            }
            None => {}
        }
        let body = match ctx.storage.get_stream(&file.object_key, None).await {
            Ok(body) => body,
            Err(err) => {
                tracing::error!(file_id = %id, error = %err, "failed to read a file for an archive");
                writeln!(manifest, "[EXCLUDED] {name}: Storage error")?;
                continue;
            }
        };

        let entry = ZipEntryBuilder::new(names.entry_name(name).into(), Compression::Stored)
            .last_modification_date(modified);
        let mut writer = zip.write_entry_stream(entry).await?.compat_write();
        tokio::io::copy(&mut body.into_async_read(), &mut writer).await?;
        writer.into_inner().close().await?;
        writeln!(manifest, "[INCLUDED] {name}")?;
        included += 1;
    }

    let entry = ZipEntryBuilder::new("manifest.txt".to_owned().into(), Compression::Stored)
        .last_modification_date(modified);
    zip.write_entry_whole(entry, manifest.as_bytes()).await?;
    let mut sink = zip.close().await?.into_inner();
    sink.shutdown().await?;
    Ok(included)
}

/// Modification time of every entry: now, in UTC (the worker container's local time).
fn zip_now() -> ZipDateTime {
    let now = Utc::now();
    ZipDateTimeBuilder::new()
        .year(now.year())
        .month(now.month())
        .day(now.day())
        .hour(now.hour())
        .minute(now.minute())
        .second(now.second())
        .build()
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use anticloud_core::model::{Role, ScanStatus, Visibility};
    use sqlx::PgPool;

    use super::*;
    use crate::test_support::{
        NewFile, drop_bucket, get, insert_file, insert_user, list_keys, put, test_ctx,
    };

    async fn file(ctx: &Ctx, owner: &str, name: &str, bytes: &[u8], scan: Option<ScanStatus>) -> String {
        let key = put(&ctx.storage, bytes, "text/plain").await;
        insert_file(
            &ctx.db,
            &NewFile {
                owner_id: Some(owner),
                display_name: name,
                mime_type: "text/plain",
                object_key: &key,
                size: i64::try_from(bytes.len()).unwrap(),
                scan_status: scan,
                visibility: Visibility::Private,
            },
        )
        .await
    }

    /// Run `unzip` with `args` on a local copy of the archive; returns stdout.
    async fn unzip(bytes: &[u8], args: &[&str]) -> String {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("archive.zip");
        tokio::fs::write(&path, bytes).await.unwrap();
        let output = tokio::process::Command::new("unzip")
            .args(args)
            .arg(&path)
            .output()
            .await
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn inaccessible_and_infected_files_are_excluded_with_reasons(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let user = insert_user(&ctx.db, Role::Viewer).await;
        let stranger = insert_user(&ctx.db, Role::Viewer).await;
        let ids = vec![
            file(&ctx, &user, "a.txt", b"alpha", Some(ScanStatus::Clean)).await,
            file(&ctx, &stranger, "b.txt", b"bravo", None).await,
            file(&ctx, &user, "c.txt", b"charlie", Some(ScanStatus::Infected)).await,
            "no-such-file".to_owned(),
        ];

        let result = build_bulk_archive(&ctx, "job-1", &ids, &user).await.unwrap();
        let key = result["archiveKey"].as_str().unwrap();
        assert!(key.starts_with("archives/"));
        assert_eq!(
            result,
            json!({ "success": true, "archiveKey": key, "downloadUrl": "/api/jobs/job-1/download" })
        );

        let zip = get(&ctx.storage, key).await;
        assert!(unzip(&zip, &["-tq"]).await.contains("No errors detected"));
        let names = unzip(&zip, &["-Z1"]).await;
        assert_eq!(names.lines().collect::<Vec<_>>(), ["a.txt", "manifest.txt"]);
        assert_eq!(
            unzip(&zip, &["-p"]).await,
            "alphaBulk Download Manifest\n\n[INCLUDED] a.txt\n[EXCLUDED] b.txt: Access denied\n[EXCLUDED] c.txt: Blocked by antivirus\n[EXCLUDED] ID no-such-file: File not found\n"
        );

        let message = sqlx::query_scalar!(r#"SELECT message FROM notification WHERE "userId" = $1"#, user)
            .fetch_one(&ctx.db)
            .await
            .unwrap();
        assert_eq!(
            message,
            "Your ZIP archive of 1 file(s) is ready to download from the jobs panel."
        );
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn an_interrupted_archive_leaves_no_object_and_a_retry_succeeds(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let user = insert_user(&ctx.db, Role::Viewer).await;
        let big = vec![b'x'; 64 * 1024 * 1024];
        let ids = vec![file(&ctx, &user, "big.bin", &big, None).await];

        // The worker dies mid-archive: the job future is dropped while the upload is running.
        let interrupted = tokio::time::timeout(
            Duration::from_millis(150),
            build_bulk_archive(&ctx, "job-2", &ids, &user),
        )
        .await;
        assert!(
            interrupted.is_err(),
            "the archive must still be running when interrupted"
        );
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(list_keys(&ctx.storage, "archives/").await, [] as [&str; 0]);

        // Recovery re-queues the job; the retry writes one complete archive under a fresh key.
        let result = build_bulk_archive(&ctx, "job-2", &ids, &user).await.unwrap();
        assert_eq!(
            list_keys(&ctx.storage, "archives/").await,
            [result["archiveKey"].as_str().unwrap()]
        );
        drop_bucket(&ctx.storage).await;
    }
}
