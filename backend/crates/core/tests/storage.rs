//! R4.1 acceptance against the dev MinIO (`TEST_MINIO_*`): streamed uploads store exact bytes
//! with a matching SHA-256, an interrupted or failed upload leaves no object and no open
//! multipart upload, and ranged reads return exact bytes. Each test uses its own bucket.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use anticloud_core::config::MinioConfig;
use anticloud_core::error::AppErrorCode;
use anticloud_core::storage::{ByteRange, PART_SIZE, Storage};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| {
        panic!("{name} must be set; run tests in the cargo toolbox (RUST_MIGRATION.md §8)")
    })
}

async fn storage() -> Storage {
    let storage = Storage::new(&MinioConfig {
        endpoint: env("TEST_MINIO_ENDPOINT"),
        port: env("TEST_MINIO_PORT").parse().unwrap(),
        access_key: env("TEST_MINIO_ACCESS_KEY"),
        secret_key: env("TEST_MINIO_SECRET_KEY").into(),
        bucket: format!("anticloud-test-{}", uuid::Uuid::new_v4().simple()),
        use_ssl: false,
        region: None,
        path_style: None,
    });
    storage.ensure_bucket().await.unwrap();
    storage
}

/// Remove every object and upload, then the bucket.
async fn drop_bucket(storage: &Storage) {
    storage.abort_stale_multipart(Duration::ZERO).await.unwrap();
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

async fn open_uploads(storage: &Storage) -> usize {
    storage
        .client()
        .list_multipart_uploads()
        .bucket(storage.bucket())
        .send()
        .await
        .unwrap()
        .uploads()
        .len()
}

fn random_bytes(len: usize) -> Vec<u8> {
    let mut data = vec![0u8; len];
    rand::fill(&mut data[..]);
    data
}

/// Yields nothing, forever: a client that stopped sending.
struct Stalled;

impl AsyncRead for Stalled {
    fn poll_read(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        _: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Poll::Pending
    }
}

/// Fails on first read: a connection reset.
struct Broken;

impl AsyncRead for Broken {
    fn poll_read(
        self: Pin<&mut Self>,
        _: &mut Context<'_>,
        _: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        Poll::Ready(Err(std::io::Error::new(
            std::io::ErrorKind::ConnectionReset,
            "client went away",
        )))
    }
}

#[tokio::test]
async fn forty_mib_stream_round_trips_with_matching_sha256_and_ranges() {
    let storage = storage().await;
    let data = random_bytes(40 * 1024 * 1024);
    let len = data.len() as u64;

    let outcome = storage
        .put_stream(
            "files/2026/01/01/big",
            &data[..],
            Some(len),
            "application/octet-stream",
        )
        .await
        .unwrap();
    assert_eq!(outcome.size, len);
    assert_eq!(outcome.sha256, hex::encode(Sha256::digest(&data)));
    assert_eq!(outcome.head, data[..outcome.head.len()]);
    assert_eq!(open_uploads(&storage).await, 0);

    let info = storage.stat("files/2026/01/01/big").await.unwrap().unwrap();
    assert_eq!(info.size, len);

    let whole = storage.get_stream("files/2026/01/01/big", None).await.unwrap();
    let whole = whole.collect().await.unwrap().into_bytes();
    assert_eq!(hex::encode(Sha256::digest(&whole)), outcome.sha256);

    let start = PART_SIZE as u64 - 10;
    let ranged = storage
        .get_stream(
            "files/2026/01/01/big",
            Some(ByteRange {
                start,
                end: Some(start + 19),
            }),
        )
        .await
        .unwrap();
    let ranged = ranged.collect().await.unwrap().into_bytes();
    assert_eq!(&ranged[..], &data[PART_SIZE - 10..PART_SIZE + 10]);

    let tail = storage
        .get_stream(
            "files/2026/01/01/big",
            Some(ByteRange {
                start: len - 5,
                end: None,
            }),
        )
        .await
        .unwrap();
    assert_eq!(
        &tail.collect().await.unwrap().into_bytes()[..],
        &data[data.len() - 5..]
    );

    drop_bucket(&storage).await;
}

#[tokio::test]
async fn dropping_an_upload_midway_leaves_no_object_and_no_multipart() {
    let storage = storage().await;
    let data = random_bytes(20 * 1024 * 1024);
    let body = (&data[..]).chain(Stalled);

    let put = storage.put_stream("files/2026/01/01/dropped", body, None, "application/octet-stream");
    assert!(
        tokio::time::timeout(Duration::from_secs(5), put).await.is_err(),
        "upload should stall"
    );

    // The drop guard aborts on a spawned task; give it a moment.
    for _ in 0..50 {
        if open_uploads(&storage).await == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(open_uploads(&storage).await, 0);
    assert!(storage.stat("files/2026/01/01/dropped").await.unwrap().is_none());
    drop_bucket(&storage).await;
}

#[tokio::test]
async fn failing_body_aborts_the_multipart_upload() {
    let storage = storage().await;
    let data = random_bytes(PART_SIZE + 1024);
    let body = (&data[..]).chain(Broken);

    let err = storage
        .put_stream("files/2026/01/01/broken", body, None, "application/octet-stream")
        .await
        .unwrap_err();
    assert_eq!(err.code(), AppErrorCode::Internal);
    assert_eq!(open_uploads(&storage).await, 0);
    assert!(storage.stat("files/2026/01/01/broken").await.unwrap().is_none());
    drop_bucket(&storage).await;
}

#[tokio::test]
async fn wrong_content_length_is_refused_and_nothing_is_stored() {
    let storage = storage().await;

    let short = storage
        .put_stream(
            "files/2026/01/01/short",
            &b"0123456789"[..],
            Some(11),
            "text/plain",
        )
        .await
        .unwrap_err();
    assert_eq!(short.code(), AppErrorCode::BadRequest);
    assert!(storage.stat("files/2026/01/01/short").await.unwrap().is_none());

    let data = random_bytes(PART_SIZE + 4096);
    let long = storage
        .put_stream(
            "files/2026/01/01/long",
            &data[..],
            Some(PART_SIZE as u64 + 1),
            "application/octet-stream",
        )
        .await
        .unwrap_err();
    assert_eq!(long.code(), AppErrorCode::BadRequest);
    assert_eq!(open_uploads(&storage).await, 0);
    assert!(storage.stat("files/2026/01/01/long").await.unwrap().is_none());
    drop_bucket(&storage).await;
}

#[tokio::test]
async fn small_objects_stat_presign_compensate_and_remove() {
    let storage = storage().await;
    let outcome = storage
        .put_stream("files/2026/01/01/small", &b"hello"[..], Some(5), "text/plain")
        .await
        .unwrap();
    assert_eq!(outcome.size, 5);
    assert_eq!(outcome.head, b"hello");

    let url = storage
        .presign_get("files/2026/01/01/small", Duration::from_secs(60))
        .await
        .unwrap();
    assert!(url.contains("files/2026/01/01/small") && url.contains("X-Amz-Signature"));

    let failed: Result<(), _> = storage
        .put_compensated(
            "files/2026/01/01/orphan",
            &b"x"[..],
            Some(1),
            "text/plain",
            |_| async { Err(anticloud_core::error::AppError::conflict("row insert failed")) },
        )
        .await;
    assert_eq!(failed.unwrap_err().code(), AppErrorCode::Conflict);
    assert!(storage.stat("files/2026/01/01/orphan").await.unwrap().is_none());

    let missing = storage
        .get_stream("files/2026/01/01/nope", None)
        .await
        .unwrap_err();
    assert_eq!(missing.code(), AppErrorCode::NotFound);

    storage
        .remove_many(&[
            "files/2026/01/01/small".to_owned(),
            "files/2026/01/01/nope".to_owned(),
        ])
        .await
        .unwrap();
    assert!(storage.stat("files/2026/01/01/small").await.unwrap().is_none());
    storage.remove("files/2026/01/01/nope").await.unwrap();
    drop_bucket(&storage).await;
}

#[tokio::test]
async fn stale_multipart_uploads_are_swept() {
    let storage = storage().await;
    storage
        .client()
        .create_multipart_upload()
        .bucket(storage.bucket())
        .key("files/2026/01/01/stale")
        .send()
        .await
        .unwrap();
    assert_eq!(
        storage
            .abort_stale_multipart(Duration::from_secs(3600))
            .await
            .unwrap(),
        0
    );
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(storage.abort_stale_multipart(Duration::ZERO).await.unwrap(), 1);
    assert_eq!(open_uploads(&storage).await, 0);
    drop_bucket(&storage).await;
}
