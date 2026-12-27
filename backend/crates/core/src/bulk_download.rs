//! Bulk downloads (port of `app/api/files/bulk-download/route.ts` and
//! `worker.ts#buildBulkArchive`).
//!
//! A selection of up to 1000 files becomes one ZIP of the files the requester may still read,
//! plus `manifest.txt` listing every requested id as INCLUDED or EXCLUDED with the TS reasons.
//! Up to [`MAX_SYNC_FILES`] files and [`MAX_SYNC_BYTES`] stream straight back to the browser; larger
//! selections become a `BULK_ARCHIVE` job the worker writes into an `archives/` object. Both paths share
//! [`Selection`] and [`write_archive`].

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::io;

use async_zip::base::write::ZipFileWriter;
use async_zip::{Compression, ZipDateTime, ZipDateTimeBuilder, ZipEntryBuilder};
use chrono::{Datelike, Timelike, Utc};
use futures::{AsyncWriteExt as _, StreamExt as _};
use serde_json::json;
use tokio::io::{AsyncWrite, AsyncWriteExt as _};
use tokio_util::io::ReaderStream;

use crate::access::{AccessUser, access_for, filter_accessible};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::file_password::is_file_locked;
use crate::jobs::{BulkArchivePayload, JobQueue};
use crate::model::ScanStatus;
use crate::scan::{ScanBlock, ScanPolicy, ScannedContent, scan_block};
use crate::storage::Storage;
use crate::zip::{ZipNamer, ZipStream};

/// Most ids one request may name (`bulkDownloadSchema`).
pub const MAX_REQUESTED: usize = 1000;
/// Up to this many files stream synchronously; more become a `BULK_ARCHIVE` job.
pub const MAX_SYNC_FILES: usize = 50;
/// Selections larger than this become a job too: the browser holds a streamed ZIP in memory.
pub const MAX_SYNC_BYTES: i64 = 500 * 1024 * 1024;
/// Buffer between the archive writer and the response; bounds memory per download.
const PIPE_BYTES: usize = 64 * 1024;

/// The facts the archive needs about one requested file.
struct SelectedFile {
    display_name: String,
    object_key: String,
    scan_status: Option<ScanStatus>,
    uploader_id: Option<String>,
}

/// Everything an archive run decides on, loaded up front.
pub struct Selection {
    file_ids: Vec<String>,
    user_id: String,
    files: HashMap<String, SelectedFile>,
    permitted: HashSet<String>,
    locked: HashSet<String>,
    policy: ScanPolicy,
}

impl Selection {
    /// Load the requested files and which of them `user` may read (`filterAccessibleFileIds`:
    /// excludes soft-deleted, expired and mention-restricted files). `user = None` (a deleted
    /// requester) permits nothing. `locked` files are only named in the manifest.
    pub async fn load(
        ctx: &Ctx,
        file_ids: Vec<String>,
        locked: Vec<String>,
        user_id: &str,
        user: Option<AccessUser<'_>>,
    ) -> AppResult<Self> {
        let permitted = match user {
            Some(user) => filter_accessible(&ctx.db, Some(user), &file_ids).await?,
            None => HashSet::new(),
        };
        // Same text as the worker's former query, so its `.sqlx` entry still applies.
        let files = sqlx::query!(
            r#"SELECT id, "displayName" AS display_name, "objectKey" AS object_key,
            "scanStatus" AS "scan_status: ScanStatus", "contentUploadedById" AS content_uploaded_by_id,
            "ownerId" AS owner_id
        FROM file WHERE id = ANY($1)"#,
            &file_ids,
        )
        .fetch_all(&ctx.db)
        .await?
        .into_iter()
        .map(|row| {
            let file = SelectedFile {
                display_name: row.display_name,
                object_key: row.object_key,
                scan_status: row.scan_status,
                uploader_id: row.content_uploaded_by_id.or(row.owner_id),
            };
            (row.id, file)
        })
        .collect();
        Ok(Self {
            file_ids,
            user_id: user_id.to_owned(),
            files,
            permitted,
            locked: locked.into_iter().collect(),
            policy: ScanPolicy::from(ctx.config.as_ref()),
        })
    }
}

/// Write every permitted, servable file plus `manifest.txt` into `sink`, then shut it down;
/// returns how many files were included. Only opening an object is forgiven ("Storage error");
/// a failure mid-copy fails the archive, as in TS.
pub async fn write_archive<W>(storage: &Storage, sink: W, selection: &Selection) -> io::Result<usize>
where
    W: AsyncWrite + Unpin,
{
    let mut zip = ZipFileWriter::with_tokio(sink);
    let mut names = ZipNamer::new();
    /* Reserved first, so a selected file of that name is the one renamed. */
    let manifest_name = names.entry_name("manifest.txt");
    let modified = zip_now();
    let mut manifest = String::from("Bulk Download Manifest\n\n");
    let mut included = 0;

    for id in &selection.file_ids {
        let Some(file) = selection.files.get(id) else {
            let _ = writeln!(manifest, "[EXCLUDED] ID {id}: File not found");
            continue;
        };
        let name = &file.display_name;
        if !selection.permitted.contains(id) {
            // The id is all the requester sent; the name would tell them more.
            let _ = writeln!(manifest, "[EXCLUDED] ID {id}: Access denied");
            continue;
        }
        if selection.locked.contains(id) {
            let _ = writeln!(
                manifest,
                "[EXCLUDED] {name}: Password protected, open it with its password first"
            );
            continue;
        }
        let content = ScannedContent {
            scan_status: file.scan_status,
            uploader_id: file.uploader_id.as_deref(),
        };
        match scan_block(selection.policy, content, Some(&selection.user_id)) {
            Some(ScanBlock::Infected) => {
                let _ = writeln!(manifest, "[EXCLUDED] {name}: Blocked by antivirus");
                continue;
            }
            Some(ScanBlock::ScanPending) => {
                let _ = writeln!(manifest, "[EXCLUDED] {name}: Awaiting virus scan");
                continue;
            }
            None => {}
        }
        let mut body = match storage.get_stream(&file.object_key, None).await {
            Ok(body) => body,
            Err(err) => {
                tracing::error!(
                    file_id = %id,
                    error = ?err.source_error(),
                    "failed to read a file for an archive"
                );
                let _ = writeln!(manifest, "[EXCLUDED] {name}: Storage error");
                continue;
            }
        };

        let entry = ZipEntryBuilder::new(names.entry_name(name).into(), Compression::Stored)
            .unix_permissions(0o644)
            .last_modification_date(modified);
        let mut writer = zip.write_entry_stream(entry).await.map_err(io::Error::other)?;
        while let Some(chunk) = body.next().await {
            writer.write_all(&chunk.map_err(io::Error::other)?).await?;
        }
        writer.close().await.map_err(io::Error::other)?;
        let _ = writeln!(manifest, "[INCLUDED] {name}");
        included += 1;
    }

    let entry = ZipEntryBuilder::new(manifest_name.into(), Compression::Stored)
        .unix_permissions(0o644)
        .last_modification_date(modified);
    zip.write_entry_whole(entry, manifest.as_bytes())
        .await
        .map_err(io::Error::other)?;
    let mut sink = zip.close().await.map_err(io::Error::other)?.into_inner();
    sink.shutdown().await?;
    Ok(included)
}

/// Modification time of every entry: now, in UTC.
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

/// What a bulk-download request produced.
pub enum BulkDownload {
    /// More than [`MAX_SYNC_FILES`] files or [`MAX_SYNC_BYTES`]: a `BULK_ARCHIVE` job was queued.
    Queued {
        /// The job to poll (`/api/v1/jobs/{id}`, then `/api/jobs/{id}/download`).
        job_id: String,
    },
    /// The archive, streamed as the client reads it.
    Stream(ZipStream),
}

/// Start a bulk download for a signed-in caller (`POST /api/files/bulk-download`).
///
/// Duplicate ids are dropped. Password-protected files this browser has not unlocked are found
/// here, because the worker has no browser cookies: `unlock_cookie(file_id)` returns the
/// caller's `ac_file_<id>` cookie. The request is audited (`file.bulk_download`).
pub async fn start(
    ctx: &Ctx,
    caller: AccessUser<'_>,
    ip: &str,
    file_ids: Vec<String>,
    unlock_cookie: &(dyn Fn(&str) -> Option<String> + Sync),
) -> AppResult<BulkDownload> {
    if file_ids.len() > MAX_REQUESTED {
        return Err(AppError::bad_request(format!(
            "Select at most {MAX_REQUESTED} files to download at once"
        )));
    }
    let mut seen = HashSet::new();
    let requested: Vec<String> = file_ids
        .into_iter()
        .filter(|id| seen.insert(id.clone()))
        .collect();

    let protected = sqlx::query!(
        r#"SELECT id, "accessPasswordHash" AS "access_password_hash!" FROM file
        WHERE id = ANY($1) AND "accessPasswordHash" IS NOT NULL"#,
        &requested,
    )
    .fetch_all(&ctx.db)
    .await?;
    let mut locked = Vec::new();
    for file in protected {
        let Some(level) = access_for(&ctx.db, &ctx.redis, Some(caller), &file.id).await? else {
            continue;
        };
        let cookie = unlock_cookie(&file.id);
        if is_file_locked(
            &file.id,
            Some(file.access_password_hash.as_str()),
            level,
            cookie.as_deref(),
            &ctx.config.better_auth_secret,
        ) {
            locked.push(file.id);
        }
    }
    let count = requested.len() - locked.len();
    if count == 0 {
        return Err(AppError::bad_request(if requested.is_empty() {
            "No files selected"
        } else {
            "Selected files are password protected"
        }));
    }

    let bytes = sqlx::query_scalar!(
        r#"SELECT COALESCE(SUM(size), 0)::bigint AS "bytes!" FROM file WHERE id = ANY($1) AND id <> ALL($2)"#,
        &requested,
        &locked,
    )
    .fetch_one(&ctx.db)
    .await?;
    let queued = count > MAX_SYNC_FILES || bytes > MAX_SYNC_BYTES;
    let entry = AuditEntry::new(AuditAction::FileBulkDownload)
        .actor(caller.id)
        .ip(ip)
        .metadata(json!({ "fileIdsCount": count, "async": queued }));
    // `targetType: "bulk"` with no target id, as TS records it.
    audit::record(
        &ctx.db,
        AuditEntry {
            target: Some(AuditTarget::Bulk),
            ..entry
        },
    )
    .await;

    if queued {
        let job = JobQueue::new(ctx.db.clone(), ctx.redis.clone())
            .enqueue(&BulkArchivePayload {
                file_ids: requested,
                locked_ids: locked,
                user_id: caller.id.to_owned(),
            })
            .await?;
        return Ok(BulkDownload::Queued { job_id: job.id });
    }

    let selection = Selection::load(ctx, requested, locked, caller.id, Some(caller)).await?;
    let storage = ctx.storage.clone();
    let (reader, writer) = tokio::io::duplex(PIPE_BYTES);
    let (failed_tx, failed_rx) = tokio::sync::oneshot::channel::<io::Error>();
    tokio::spawn(async move {
        if let Err(err) = write_archive(&storage, writer, &selection).await {
            tracing::error!(error = %err, "bulk download archive failed");
            let _ = failed_tx.send(err);
        }
    });
    // A failure mid-archive ends the body with an error, so the browser's download fails
    // instead of completing with a truncated file.
    let failure = futures::stream::once(async move { failed_rx.await.ok() })
        .filter_map(|err| async move { err.map(Err) });
    Ok(BulkDownload::Stream(Box::pin(
        ReaderStream::new(reader).chain(failure),
    )))
}
