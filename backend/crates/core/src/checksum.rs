//! Streaming SHA-256 (R4.1; port of `lib/checksum.ts`).
//!
//! [`HashingReader`] sits between a request body and object storage, so content is hashed,
//! counted and its first bytes captured for MIME sniffing in the same single pass that
//! uploads it, without buffering the whole body.

use std::pin::Pin;
use std::task::{Context, Poll};

use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, ReadBuf};

use crate::error::AppResult;
use crate::sniff::SNIFF_HEAD_BYTES;

/// What a finished [`HashingReader`] saw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamDigest {
    /// Lowercase hex SHA-256 of every byte read.
    pub sha256: String,
    /// Number of bytes read.
    pub bytes: u64,
    /// The first [`SNIFF_HEAD_BYTES`] bytes (fewer for a shorter stream), for
    /// [`crate::sniff::resolve_upload_mime`].
    pub head: Vec<u8>,
}

/// Pass-through reader that hashes, counts and keeps the head of everything read through it
/// (`hashStream`).
#[derive(Debug)]
pub struct HashingReader<R> {
    inner: R,
    hasher: Sha256,
    bytes: u64,
    head: Vec<u8>,
}

impl<R> HashingReader<R> {
    /// Wrap a reader.
    pub fn new(inner: R) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            bytes: 0,
            head: Vec::new(),
        }
    }

    /// Bytes read so far.
    #[must_use]
    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// Finish: the digest of everything read so far. Only meaningful once the inner reader
    /// reached EOF.
    #[must_use]
    pub fn finish(self) -> StreamDigest {
        StreamDigest {
            sha256: hex::encode(self.hasher.finalize()),
            bytes: self.bytes,
            head: self.head,
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for HashingReader<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let poll = Pin::new(&mut self.inner).poll_read(cx, buf);
        if let Poll::Ready(Ok(())) = &poll {
            let this = &mut *self;
            let fresh = &buf.filled()[before..];
            this.hasher.update(fresh);
            this.bytes += fresh.len() as u64;
            let missing = SNIFF_HEAD_BYTES.saturating_sub(this.head.len());
            this.head.extend_from_slice(&fresh[..missing.min(fresh.len())]);
        }
        poll
    }
}

/// SHA-256 and length of an entire reader (`sha256OfStream`, used by backfills).
pub async fn sha256_of_stream<R: AsyncRead + Unpin>(reader: R) -> AppResult<(String, u64)> {
    let mut hashing = HashingReader::new(reader);
    let mut buf = vec![0u8; 64 * 1024];
    while hashing.read(&mut buf).await? > 0 {}
    let digest = hashing.finish();
    Ok((digest.sha256, digest.bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn hashes_counts_and_keeps_the_head() {
        let data: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
        let mut reader = HashingReader::new(&data[..]);
        let mut sink = Vec::new();
        tokio::io::copy(&mut reader, &mut sink).await.unwrap();
        let digest = reader.finish();
        assert_eq!(sink, data);
        assert_eq!(digest.bytes, 10_000);
        assert_eq!(digest.sha256, hex::encode(Sha256::digest(&data)));
        assert_eq!(digest.head, data[..SNIFF_HEAD_BYTES]);
    }

    #[tokio::test]
    async fn empty_stream_has_the_empty_digest() {
        let (sha256, bytes) = sha256_of_stream(&b""[..]).await.unwrap();
        assert_eq!(bytes, 0);
        assert_eq!(
            sha256,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[tokio::test]
    async fn short_stream_keeps_all_bytes_as_head() {
        let mut reader = HashingReader::new(&b"%PDF-1.7"[..]);
        tokio::io::copy(&mut reader, &mut tokio::io::sink())
            .await
            .unwrap();
        assert_eq!(reader.finish().head, b"%PDF-1.7");
    }
}
