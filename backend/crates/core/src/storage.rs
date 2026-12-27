//! S3-compatible object storage, the only code that talks to the bucket (R0.4/R4.1; port of
//! `lib/storage.ts`).
//!
//! Rule kept from TS: no other module builds or parses object keys. Callers pass ids and a
//! [`KeyPrefix`]; [`build_object_key`] owns the mapping to `<prefix>/<yyyy>/<mm>/<dd>/<id>`.
//! The same `MINIO_*` settings point at a local MinIO or a cloud provider (R2, AWS S3, B2).
//!
//! Memory per request is bounded: uploads hold at most [`MAX_PARTS_IN_FLIGHT`] parts of
//! [`PART_SIZE`] bytes, downloads hand the SDK's chunked [`ByteStream`] to the caller.

use std::io;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use aws_sdk_s3::Client;
use aws_sdk_s3::config::{BehaviorVersion, Builder, Credentials, Region};
use aws_sdk_s3::operation::create_bucket::CreateBucketError;
use aws_sdk_s3::operation::get_object::GetObjectError;
use aws_sdk_s3::operation::head_bucket::HeadBucketError;
use aws_sdk_s3::operation::head_object::HeadObjectError;
use aws_sdk_s3::presigning::PresigningConfig;
pub use aws_sdk_s3::primitives::ByteStream;
use aws_sdk_s3::types::{
    BucketLocationConstraint, CompletedMultipartUpload, CompletedPart, CreateBucketConfiguration, Delete,
    ObjectIdentifier,
};
use chrono::{DateTime, Datelike, Utc};
use secrecy::ExposeSecret;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::task::JoinSet;

use crate::checksum::HashingReader;
use crate::config::MinioConfig;
use crate::error::{AppError, AppResult};
use crate::ids::new_uuid;

/// Bodies up to this size go up in one `PutObject`; larger ones as multipart uploads with
/// parts of this size.
// ponytail: fixed 16 MiB parts cap an object at 160 GiB (S3's 10 000-part limit); raise the
// part size for very large files or fast links.
pub const PART_SIZE: usize = 16 * 1024 * 1024;
/// Multipart parts uploaded concurrently (memory ceiling: this many [`PART_SIZE`] buffers).
pub const MAX_PARTS_IN_FLIGHT: usize = 4;
/// S3's part-count ceiling.
const MAX_PARTS: i32 = 10_000;
/// Keys per `DeleteObjects` request (S3 maximum).
const DELETE_BATCH: usize = 1000;

/// Logical prefixes of the flat object namespace (`KeyPrefix` in `lib/storage.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyPrefix {
    /// File content and versions.
    File,
    /// Derived content (compressed copies).
    Derived,
    /// Bulk-download archives.
    Archive,
    /// Preview thumbnails.
    Thumbnail,
    /// User avatars.
    Avatar,
}

impl KeyPrefix {
    /// The prefix as stored in keys.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::File => "files",
            Self::Derived => "derived",
            Self::Archive => "archives",
            Self::Thumbnail => "thumbs",
            Self::Avatar => "avatars",
        }
    }
}

/// A physical object key and the internal id it was built from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectKey {
    /// `<prefix>/<yyyy>/<mm>/<dd>/<id>`.
    pub key: String,
    /// The id in the last segment; stored next to the key in Postgres.
    pub id: String,
}

/// Map an id + prefix to a physical key (`buildObjectKey`). The key never contains a
/// user-visible name. `id` defaults to a new uuid v4, `at` to now; the date is UTC.
#[must_use]
pub fn build_object_key(id: Option<&str>, prefix: KeyPrefix, at: Option<DateTime<Utc>>) -> ObjectKey {
    let id = id.map_or_else(new_uuid, str::to_owned);
    let d = at.unwrap_or_else(Utc::now);
    let key = format!(
        "{}/{:04}/{:02}/{:02}/{id}",
        prefix.as_str(),
        d.year(),
        d.month(),
        d.day()
    );
    ObjectKey { key, id }
}

/// Result of [`Storage::put_stream`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PutOutcome {
    /// Bytes stored.
    pub size: u64,
    /// Lowercase hex SHA-256 of the stored bytes.
    pub sha256: String,
    /// The first bytes of the content, for [`crate::sniff::resolve_upload_mime`].
    pub head: Vec<u8>,
}

/// Inclusive byte range of a ranged read; `end: None` reads to the end of the object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    /// First byte (zero-based).
    pub start: u64,
    /// Last byte, inclusive.
    pub end: Option<u64>,
}

impl ByteRange {
    /// Single `Range` header against a known size (`parseRangeHeader`): `bytes=a-b`, `bytes=a-`
    /// and suffix `bytes=-n`, clamped and inclusive. `None` for no usable range (absent,
    /// malformed, multi-range or unsatisfiable): the whole body is served then.
    #[must_use]
    pub fn from_header(header: Option<&str>, size: u64) -> Option<(u64, u64)> {
        let spec = header?.trim().strip_prefix("bytes=")?;
        if size == 0 {
            return None;
        }
        let (raw_start, raw_end) = spec.split_once('-')?;
        let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
        if !digits(raw_start) || !digits(raw_end) || (raw_start.is_empty() && raw_end.is_empty()) {
            return None;
        }
        let (start, end) = if raw_start.is_empty() {
            let suffix: u64 = raw_end.parse().ok()?;
            if suffix == 0 {
                return None;
            }
            (size.saturating_sub(suffix), size - 1)
        } else {
            let start: u64 = raw_start.parse().ok()?;
            let end = if raw_end.is_empty() {
                size - 1
            } else {
                raw_end.parse().ok()?
            };
            (start, end)
        };
        if start > end || start >= size {
            return None;
        }
        Some((start, end.min(size - 1)))
    }

    /// The HTTP `Range` header value sent to S3.
    fn header(self) -> String {
        match self.end {
            Some(end) => format!("bytes={}-{end}", self.start),
            None => format!("bytes={}-", self.start),
        }
    }
}

/// Object metadata without the body (`statObject`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObjectStat {
    /// Size in bytes.
    pub size: u64,
    /// Entity tag as returned by the server.
    pub etag: Option<String>,
    /// Last modification time.
    pub last_modified: Option<DateTime<Utc>>,
}

/// Region signed with when `MINIO_REGION` is unset (what MinIO and the JS SDK assume).
const DEFAULT_REGION: &str = "us-east-1";

/// Handle to the single bucket. Cheap to clone (the SDK client is `Arc` inside).
#[derive(Clone, Debug)]
pub struct Storage {
    client: Client,
    bucket: Arc<str>,
    region: Option<String>,
}

impl Storage {
    /// Build the client. No network I/O happens here.
    #[must_use]
    pub fn new(minio: &MinioConfig) -> Self {
        let credentials = Credentials::new(
            minio.access_key.clone(),
            minio.secret_key.expose_secret().to_owned(),
            None,
            None,
            "anticloud-config",
        );
        let config = Builder::new()
            .behavior_version(BehaviorVersion::latest())
            .endpoint_url(minio.endpoint_url())
            .region(Region::new(
                minio.region.clone().unwrap_or_else(|| DEFAULT_REGION.to_owned()),
            ))
            .credentials_provider(credentials)
            .force_path_style(minio.path_style())
            .build();
        Self {
            client: Client::from_conf(config),
            bucket: Arc::from(minio.bucket.as_str()),
            region: minio.region.clone(),
        }
    }

    /// The raw SDK client, for operations this module does not wrap.
    #[must_use]
    pub fn client(&self) -> &Client {
        &self.client
    }

    /// Name of the bucket every object lives in.
    #[must_use]
    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    /// Create the bucket if it does not exist yet. Called on API boot so a fresh environment
    /// does not fail every upload with `NoSuchBucket`.
    pub async fn ensure_bucket(&self) -> AppResult<()> {
        match self.client.head_bucket().bucket(self.bucket()).send().await {
            Ok(_) => return Ok(()),
            Err(err) if err.as_service_error().is_some_and(HeadBucketError::is_not_found) => {}
            Err(err) => return Err(AppError::internal(err)),
        }
        let mut create = self.client.create_bucket().bucket(self.bucket());
        // Like the JS SDK: a non-default region is sent as the location constraint.
        if let Some(region) = self.region.as_deref().filter(|r| *r != DEFAULT_REGION) {
            create = create.create_bucket_configuration(
                CreateBucketConfiguration::builder()
                    .location_constraint(BucketLocationConstraint::from(region))
                    .build(),
            );
        }
        match create.send().await {
            Ok(_) => {
                tracing::info!(bucket = self.bucket(), "created storage bucket");
                Ok(())
            }
            // Another process created it between the two calls.
            Err(err)
                if err
                    .as_service_error()
                    .is_some_and(CreateBucketError::is_bucket_already_owned_by_you) =>
            {
                Ok(())
            }
            Err(err) => Err(AppError::internal(err)),
        }
    }

    /// Readiness probe: `HeadBucket` on the configured bucket.
    pub async fn health(&self) -> AppResult<()> {
        self.client
            .head_bucket()
            .bucket(self.bucket())
            .send()
            .await
            .map(|_| ())
            .map_err(AppError::internal)
    }

    /// Store a body under `key`, hashing it on the way (`putObject` + `hashStream`).
    ///
    /// Up to [`PART_SIZE`] bytes are sent as one `PutObject`; larger bodies as a multipart
    /// upload with at most [`MAX_PARTS_IN_FLIGHT`] parts in flight. When `expected_len` is
    /// given, a body that is shorter or longer is refused with `400 BAD_REQUEST`. On any error,
    /// and when the returned future is dropped (client disconnect), the multipart upload is
    /// aborted, so no partial object or dangling upload remains.
    #[tracing::instrument(skip_all, fields(key))]
    pub async fn put_stream<R: AsyncRead + Unpin + Send>(
        &self,
        key: &str,
        body: R,
        expected_len: Option<u64>,
        content_type: &str,
    ) -> AppResult<PutOutcome> {
        let mut reader = HashingReader::new(body);
        let first = read_part(&mut reader, expected_len).await?;
        if first.len() < PART_SIZE {
            check_exact_len(reader.bytes(), expected_len)?;
            self.client
                .put_object()
                .bucket(self.bucket())
                .key(key)
                .content_type(content_type)
                .body(ByteStream::from(first))
                .send()
                .await
                .map_err(AppError::internal)?;
        } else {
            self.put_multipart(key, &mut reader, first, expected_len, content_type)
                .await?;
        }
        let digest = reader.finish();
        Ok(PutOutcome {
            size: digest.bytes,
            sha256: digest.sha256,
            head: digest.head,
        })
    }

    /// [`Storage::put_stream`], then `after_put` (e.g. the row insert). If `after_put` fails,
    /// the stored object is removed so no orphan remains, and its error is returned
    /// (`putObjectCompensated`).
    pub async fn put_compensated<R, F, Fut, T>(
        &self,
        key: &str,
        body: R,
        expected_len: Option<u64>,
        content_type: &str,
        after_put: F,
    ) -> AppResult<T>
    where
        R: AsyncRead + Unpin + Send,
        F: FnOnce(PutOutcome) -> Fut,
        Fut: Future<Output = AppResult<T>>,
    {
        let outcome = self.put_stream(key, body, expected_len, content_type).await?;
        match after_put(outcome).await {
            Ok(value) => Ok(value),
            Err(err) => {
                if let Err(cleanup) = self.remove(key).await {
                    tracing::warn!(key, error = ?cleanup.source_error(), "failed to remove orphaned object");
                }
                Err(err)
            }
        }
    }

    /// Multipart path of [`Storage::put_stream`]; `first` is the already read first part.
    async fn put_multipart<R: AsyncRead + Unpin + Send>(
        &self,
        key: &str,
        reader: &mut HashingReader<R>,
        first: Vec<u8>,
        expected_len: Option<u64>,
        content_type: &str,
    ) -> AppResult<()> {
        let created = self
            .client
            .create_multipart_upload()
            .bucket(self.bucket())
            .key(key)
            .content_type(content_type)
            .send()
            .await
            .map_err(AppError::internal)?;
        let upload_id = created
            .upload_id()
            .ok_or_else(|| AppError::internal(anyhow::anyhow!("multipart upload without an id")))?
            .to_owned();
        let mut guard = AbortGuard {
            client: self.client.clone(),
            bucket: self.bucket.clone(),
            key: key.to_owned(),
            upload_id: Some(upload_id.clone()),
        };

        let uploaded = async {
            let mut tasks: JoinSet<AppResult<CompletedPart>> = JoinSet::new();
            let mut parts = Vec::new();
            let mut part = first;
            let mut part_number = 1;
            while !part.is_empty() {
                if part_number > MAX_PARTS {
                    return Err(AppError::bad_request("File is too large"));
                }
                while tasks.len() >= MAX_PARTS_IN_FLIGHT {
                    parts.push(join_part(&mut tasks).await?);
                }
                tasks.spawn(upload_part(
                    self.client.clone(),
                    self.bucket.clone(),
                    key.to_owned(),
                    upload_id.clone(),
                    part_number,
                    part,
                ));
                part_number += 1;
                part = read_part(reader, expected_len).await?;
            }
            while !tasks.is_empty() {
                parts.push(join_part(&mut tasks).await?);
            }
            check_exact_len(reader.bytes(), expected_len)?;
            parts.sort_by_key(CompletedPart::part_number);
            self.client
                .complete_multipart_upload()
                .bucket(self.bucket())
                .key(key)
                .upload_id(&upload_id)
                .multipart_upload(CompletedMultipartUpload::builder().set_parts(Some(parts)).build())
                .send()
                .await
                .map_err(AppError::internal)?;
            Ok(())
        }
        .await;

        let pending_abort = guard.upload_id.take();
        if uploaded.is_err()
            && let Some(upload_id) = pending_abort
        {
            abort_upload(&self.client, &self.bucket, key, &upload_id).await;
        }
        uploaded
    }

    /// Open the content of `key`, optionally a byte range of it (`getObjectStream`,
    /// `getPartialObjectStream`). The body streams; nothing is buffered here. A missing object
    /// is `404 NOT_FOUND`.
    #[tracing::instrument(skip_all, fields(key))]
    pub async fn get_stream(&self, key: &str, range: Option<ByteRange>) -> AppResult<ByteStream> {
        let output = self
            .client
            .get_object()
            .bucket(self.bucket())
            .key(key)
            .set_range(range.map(ByteRange::header))
            .send()
            .await
            .map_err(|err| {
                if err.as_service_error().is_some_and(GetObjectError::is_no_such_key) {
                    AppError::not_found("File not found")
                } else {
                    AppError::internal(err)
                }
            })?;
        Ok(output.body)
    }

    /// Metadata of `key` without the body (`statObject`); `None` when it does not exist.
    pub async fn stat(&self, key: &str) -> AppResult<Option<ObjectStat>> {
        match self
            .client
            .head_object()
            .bucket(self.bucket())
            .key(key)
            .send()
            .await
        {
            Ok(head) => Ok(Some(ObjectStat {
                size: head
                    .content_length()
                    .and_then(|n| u64::try_from(n).ok())
                    .unwrap_or_default(),
                etag: head.e_tag().map(str::to_owned),
                last_modified: head
                    .last_modified()
                    .and_then(|t| DateTime::from_timestamp(t.secs(), t.subsec_nanos())),
            })),
            Err(err) if err.as_service_error().is_some_and(HeadObjectError::is_not_found) => Ok(None),
            Err(err) => Err(AppError::internal(err)),
        }
    }

    /// Remove one object (`removeObject`). Removing a missing key succeeds.
    pub async fn remove(&self, key: &str) -> AppResult<()> {
        self.client
            .delete_object()
            .bucket(self.bucket())
            .key(key)
            .send()
            .await
            .map(|_| ())
            .map_err(AppError::internal)
    }

    /// Remove many objects with `DeleteObjects` in batches of 1000 (`removeObjects`). Missing
    /// keys are ignored; any other per-key failure fails the call.
    pub async fn remove_many(&self, keys: &[String]) -> AppResult<()> {
        for batch in keys.chunks(DELETE_BATCH) {
            let objects = batch
                .iter()
                .map(|key| ObjectIdentifier::builder().key(key).build())
                .collect::<Result<Vec<_>, _>>()
                .map_err(AppError::internal)?;
            let delete = Delete::builder()
                .set_objects(Some(objects))
                .quiet(true)
                .build()
                .map_err(AppError::internal)?;
            let output = self
                .client
                .delete_objects()
                .bucket(self.bucket())
                .delete(delete)
                .send()
                .await
                .map_err(AppError::internal)?;
            if let Some(failed) = output.errors().iter().find(|e| e.code() != Some("NoSuchKey")) {
                return Err(AppError::internal(anyhow::anyhow!(
                    "failed to delete {}: {}",
                    failed.key().unwrap_or_default(),
                    failed.code().unwrap_or_default()
                )));
            }
        }
        Ok(())
    }

    /// A presigned GET URL valid for `ttl` (`presignedGetUrl`). Never log the result.
    pub async fn presign_get(&self, key: &str, ttl: Duration) -> AppResult<String> {
        let config = PresigningConfig::expires_in(ttl).map_err(AppError::internal)?;
        let request = self
            .client
            .get_object()
            .bucket(self.bucket())
            .key(key)
            .presigned(config)
            .await
            .map_err(AppError::internal)?;
        Ok(request.uri().to_owned())
    }

    /// Abort every multipart upload started more than `older_than` ago: the ones a crash or
    /// a killed process left behind (`listIncompleteUploads` + `abortMultipartUpload`, used by
    /// the maintenance sweep). Returns how many were aborted.
    pub async fn abort_stale_multipart(&self, older_than: Duration) -> AppResult<u32> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(AppError::internal)?;
        let cutoff = i64::try_from(now.saturating_sub(older_than).as_secs()).unwrap_or(i64::MAX);
        let mut aborted = 0;
        let (mut key_marker, mut upload_marker): (Option<String>, Option<String>) = (None, None);
        loop {
            let page = self
                .client
                .list_multipart_uploads()
                .bucket(self.bucket())
                .set_key_marker(key_marker.take())
                .set_upload_id_marker(upload_marker.take())
                .send()
                .await
                .map_err(AppError::internal)?;
            for upload in page.uploads() {
                let stale = upload.initiated().is_some_and(|t| t.secs() < cutoff);
                if let (true, Some(key), Some(upload_id)) = (stale, upload.key(), upload.upload_id()) {
                    self.client
                        .abort_multipart_upload()
                        .bucket(self.bucket())
                        .key(key)
                        .upload_id(upload_id)
                        .send()
                        .await
                        .map_err(AppError::internal)?;
                    aborted += 1;
                }
            }
            if page.is_truncated() != Some(true) {
                return Ok(aborted);
            }
            key_marker = page.next_key_marker().map(str::to_owned);
            upload_marker = page.next_upload_id_marker().map(str::to_owned);
            if key_marker.is_none() && upload_marker.is_none() {
                return Ok(aborted);
            }
        }
    }
}

/// Read up to one part from the body; refuses early when the body exceeds `expected_len`.
async fn read_part<R: AsyncRead + Unpin>(
    reader: &mut HashingReader<R>,
    expected_len: Option<u64>,
) -> AppResult<Vec<u8>> {
    let mut part = Vec::with_capacity(PART_SIZE);
    (&mut *reader)
        .take(PART_SIZE as u64)
        .read_to_end(&mut part)
        .await
        .map_err(|err| match err.kind() {
            /* The sender stopped or stalled. */
            io::ErrorKind::ConnectionAborted | io::ErrorKind::TimedOut => length_mismatch(),
            _ => err.into(),
        })?;
    if expected_len.is_some_and(|len| reader.bytes() > len) {
        return Err(length_mismatch());
    }
    Ok(part)
}

/// After EOF: the body must be exactly `expected_len` bytes when one was given.
fn check_exact_len(read: u64, expected_len: Option<u64>) -> AppResult<()> {
    match expected_len {
        Some(len) if len != read => Err(length_mismatch()),
        _ => Ok(()),
    }
}

fn length_mismatch() -> AppError {
    AppError::bad_request("Upload was incomplete. Please try again.")
}

/// Upload one multipart part.
async fn upload_part(
    client: Client,
    bucket: Arc<str>,
    key: String,
    upload_id: String,
    part_number: i32,
    bytes: Vec<u8>,
) -> AppResult<CompletedPart> {
    let output = client
        .upload_part()
        .bucket(&*bucket)
        .key(key)
        .upload_id(upload_id)
        .part_number(part_number)
        .body(ByteStream::from(bytes))
        .send()
        .await
        .map_err(AppError::internal)?;
    Ok(CompletedPart::builder()
        .set_e_tag(output.e_tag().map(str::to_owned))
        .part_number(part_number)
        .build())
}

/// Wait for the next finished part upload.
async fn join_part(tasks: &mut JoinSet<AppResult<CompletedPart>>) -> AppResult<CompletedPart> {
    match tasks.join_next().await {
        Some(Ok(part)) => part,
        Some(Err(err)) => Err(AppError::internal(err)),
        None => Err(AppError::internal(anyhow::anyhow!("no part upload in flight"))),
    }
}

/// Abort a multipart upload, logging (not returning) a failure: callers are already on an
/// error path, and the maintenance sweep is the backstop.
async fn abort_upload(client: &Client, bucket: &str, key: &str, upload_id: &str) {
    let result = client
        .abort_multipart_upload()
        .bucket(bucket)
        .key(key)
        .upload_id(upload_id)
        .send()
        .await;
    if let Err(err) = result {
        tracing::warn!(key, error = %aws_sdk_s3::error::DisplayErrorContext(&err), "failed to abort multipart upload");
    }
}

/// Aborts the multipart upload when the upload future is dropped before finishing (client
/// disconnect, request timeout). Normal and error paths take the id first and handle it.
struct AbortGuard {
    client: Client,
    bucket: Arc<str>,
    key: String,
    upload_id: Option<String>,
}

impl Drop for AbortGuard {
    fn drop(&mut self) {
        let Some(upload_id) = self.upload_id.take() else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            tracing::warn!(key = %self.key, "upload dropped outside the runtime; left for the stale sweep");
            return;
        };
        let (client, bucket, key) = (
            self.client.clone(),
            self.bucket.clone(),
            std::mem::take(&mut self.key),
        );
        runtime.spawn(async move { abort_upload(&client, &bucket, &key, &upload_id).await });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_keys_like_build_object_key() {
        let at = DateTime::parse_from_rfc3339("2026-03-07T23:59:59Z")
            .unwrap()
            .with_timezone(&Utc);
        let key = build_object_key(
            Some("0f8fad5b-d9cb-469f-a165-70867728950e"),
            KeyPrefix::File,
            Some(at),
        );
        assert_eq!(key.key, "files/2026/03/07/0f8fad5b-d9cb-469f-a165-70867728950e");
        assert_eq!(key.id, "0f8fad5b-d9cb-469f-a165-70867728950e");
        let thumb = build_object_key(Some("abc"), KeyPrefix::Thumbnail, Some(at));
        assert_eq!(thumb.key, "thumbs/2026/03/07/abc");
        let generated = build_object_key(None, KeyPrefix::Avatar, None);
        assert!(generated.key.starts_with("avatars/") && generated.key.ends_with(&generated.id));
        assert_eq!(generated.id.len(), 36);
    }

    #[test]
    fn range_headers() {
        assert_eq!(
            ByteRange {
                start: 0,
                end: Some(99)
            }
            .header(),
            "bytes=0-99"
        );
        assert_eq!(
            ByteRange {
                start: 500,
                end: None
            }
            .header(),
            "bytes=500-"
        );
    }
}
