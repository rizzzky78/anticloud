//! R4.4 acceptance: a 2 GiB upload through `POST /api/files/upload` completes while the
//! process RSS stays under 150 MiB. Its own test binary, so the RSS sampled from
//! `/proc/self/status` belongs to this upload alone.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::http::StatusCode;
use common::{body_json, ctx, drop_bucket, request, send, sign_in};
use sqlx::PgPool;

const TOTAL: u64 = 2 * 1024 * 1024 * 1024;
const CHUNK: usize = 1024 * 1024;
const RSS_CEILING: u64 = 150 * 1024 * 1024;

/// Current resident set size in bytes.
fn rss_bytes() -> u64 {
    let status = std::fs::read_to_string("/proc/self/status").unwrap();
    let kib: u64 = status
        .lines()
        .find_map(|l| l.strip_prefix("VmRSS:"))
        .and_then(|v| v.trim().trim_end_matches("kB").trim().parse().ok())
        .unwrap();
    kib * 1024
}

#[sqlx::test(migrations = "../../migrations")]
async fn two_gib_upload_stays_under_150_mib_rss(db: PgPool) {
    let ctx = ctx(db, &[]).await;
    let app = anticloud_api::app(ctx.clone());
    let (_, cookie) = sign_in(&ctx, "VIEWER", None).await;

    let mut chunk = vec![0u8; CHUNK];
    rand::fill(&mut chunk[..]);
    let chunk = Bytes::from(chunk);
    let chunks = usize::try_from(TOTAL / CHUNK as u64).unwrap();
    let stream = futures::stream::iter((0..chunks).map(move |_| Ok::<_, std::io::Error>(chunk.clone())));

    let peak = Arc::new(AtomicU64::new(rss_bytes()));
    let done = Arc::new(AtomicBool::new(false));
    let sampler = {
        let (peak, done) = (peak.clone(), done.clone());
        tokio::spawn(async move {
            while !done.load(Ordering::Relaxed) {
                peak.fetch_max(rss_bytes(), Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
    };

    let upload = request("POST", "/api/files/upload", Some(&cookie))
        .header("content-length", TOTAL)
        .header("content-type", "application/octet-stream")
        .header("x-display-name", "backup.bin")
        .body(Body::from_stream(stream))
        .unwrap();
    let response = send(&app, upload).await;
    done.store(true, Ordering::Relaxed);
    sampler.await.unwrap();

    assert_eq!(response.status(), StatusCode::CREATED);
    let id = body_json(response).await["id"].as_str().unwrap().to_owned();
    let size: i64 = sqlx::query_scalar("SELECT size FROM file WHERE id = $1")
        .bind(&id)
        .fetch_one(&ctx.db)
        .await
        .unwrap();
    assert_eq!(u64::try_from(size).unwrap(), TOTAL);
    let peak = peak.load(Ordering::Relaxed);
    assert!(peak < RSS_CEILING, "peak RSS {} MiB", peak / 1024 / 1024);
    eprintln!("2 GiB upload peak RSS: {} MiB", peak / 1024 / 1024);
    drop_bucket(&ctx).await;
}
