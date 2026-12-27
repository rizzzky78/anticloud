//! `BULK_ARCHIVE` jobs (R10.2; port of `worker.ts#buildBulkArchive`).
//!
//! A ZIP of the requested files the requester may still read is streamed straight into an
//! `archives/` object through an in-memory pipe: [`core::bulk_download::write_archive`] fills one
//! end while the multipart upload drains the other. The archive (stored entries, `ZipNamer`
//! names, `manifest.txt` with the TS reasons) is the same one the synchronous
//! `POST /api/files/bulk-download` streams. Each attempt writes a fresh key and removes it on
//! failure, so retries stay idempotent; a worker killed mid-archive leaves only an unfinished
//! multipart upload, which never becomes an object.
//!
//! [`core::bulk_download::write_archive`]: anticloud_core::bulk_download::write_archive

use anticloud_core::access::AccessUser;
use anticloud_core::bulk_download::{Selection, write_archive};
use anticloud_core::ctx::Ctx;
use anticloud_core::model::User;
use anticloud_core::notify::{NotificationKind, NotifyInput, notify};
use anticloud_core::storage::{KeyPrefix, build_object_key};
use serde_json::json;

/// Buffer of the pipe between the ZIP writer and the upload.
const PIPE_BUFFER: usize = 256 * 1024;

/// Build the archive and return `{ success, archiveKey, downloadUrl }`.
pub async fn build_bulk_archive(
    ctx: &Ctx,
    job_id: &str,
    file_ids: &[String],
    locked_ids: &[String],
    user_id: &str,
) -> anyhow::Result<serde_json::Value> {
    let requester = User::find(&ctx.db, user_id).await?;
    let access = requester.as_ref().map(|user| AccessUser {
        id: &user.id,
        role: user.role,
    });
    let selection = Selection::load(ctx, file_ids.to_vec(), locked_ids.to_vec(), user_id, access).await?;

    let target = build_object_key(None, KeyPrefix::Archive, None);
    let (zip_end, upload_end) = tokio::io::duplex(PIPE_BUFFER);
    // The first error drops the other side: a failed upload breaks the pipe, and a failed ZIP
    // drops the unfinished upload (which aborts its multipart upload).
    // Boxed: the ZIP writer state is large and would bloat every caller's future.
    let built = tokio::try_join!(
        Box::pin(async {
            write_archive(&ctx.storage, zip_end, &selection)
                .await
                .map_err(anyhow::Error::from)
        }),
        async {
            ctx.storage
                .put_stream(&target.key, upload_end, None, "application/zip")
                .await
                .map_err(anyhow::Error::from)
        },
    );
    let included = match built {
        Ok((included, _stored)) => included,
        Err(err) => {
            if let Err(cleanup) = ctx.storage.remove(&target.key).await {
                tracing::warn!(key = %target.key, error = %cleanup, "failed to remove partial archive");
            }
            return Err(err);
        }
    };

    let message =
        format!("Your ZIP archive of {included} file(s) is ready to download from the Task Console.");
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

        let result = build_bulk_archive(&ctx, "job-1", &ids, &[], &user).await.unwrap();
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
            format!(
                "alphaBulk Download Manifest\n\n[INCLUDED] a.txt\n[EXCLUDED] ID {}: Access denied\n[EXCLUDED] c.txt: Blocked by antivirus\n[EXCLUDED] ID no-such-file: File not found\n",
                ids[1]
            )
        );

        let message = sqlx::query_scalar!(r#"SELECT message FROM notification WHERE "userId" = $1"#, user)
            .fetch_one(&ctx.db)
            .await
            .unwrap();
        assert_eq!(
            message,
            "Your ZIP archive of 1 file(s) is ready to download from the Task Console."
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
            build_bulk_archive(&ctx, "job-2", &ids, &[], &user),
        )
        .await;
        assert!(
            interrupted.is_err(),
            "the archive must still be running when interrupted"
        );
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(list_keys(&ctx.storage, "archives/").await, [] as [&str; 0]);

        // Recovery re-queues the job; the retry writes one complete archive under a fresh key.
        let result = build_bulk_archive(&ctx, "job-2", &ids, &[], &user).await.unwrap();
        assert_eq!(
            list_keys(&ctx.storage, "archives/").await,
            [result["archiveKey"].as_str().unwrap()]
        );
        drop_bucket(&ctx.storage).await;
    }
}
