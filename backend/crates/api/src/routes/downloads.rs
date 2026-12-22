//! Byte routes that serve stored content (R4.3): file content with `Range`, historical
//! versions, public permanent links, bulk downloads, bulk-archive downloads and avatars. Same paths, statuses
//! and headers as the TS route handlers; bodies stream from storage and are never buffered.
//!
//! Every "may not see it" outcome is an empty `404` (empty `401` where TS answered that), so
//! callers cannot tell a missing file from a forbidden one. Scan blocks are `423` JSON, and only
//! after access was confirmed.

use anticloud_core::access::AccessUser;
use anticloud_core::audit::{AuditAction, AuditEntry, AuditTarget, record};
use anticloud_core::bulk_download::{BulkDownload, start as start_bulk_download};
use anticloud_core::content::{
    PREVIEW_ORIGINAL_MAX_BYTES, avatar_key, job_archive, permanent_file, readable_file, readable_version,
};
use anticloud_core::content_headers::ContentHeaders;
use anticloud_core::crypto::unlock_cookie_name;
use anticloud_core::model::File;
use anticloud_core::scan::{ScanPolicy, ScannedContent, assert_servable, scan_block};
use anticloud_core::storage::{ByteRange, ByteStream};
use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::{Deserialize, Serialize};
use serde_json::json;
use validator::Validate;

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{CurrentUser, MaybeUser, ValidJson};

/// Content routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/files/{id}", get(file_content))
        .route("/api/files/bulk-download", post(bulk_download))
        .route("/api/files/{id}/versions/{version_id}", get(version_content))
        .route("/api/files/p/{token}", get(permanent_content))
        .route("/api/jobs/{id}/download", get(job_download))
        .route("/api/avatars/{user_id}", get(avatar))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(
    file_content,
    version_content,
    permanent_content,
    bulk_download,
    job_download,
    avatar
))]
pub(crate) struct ApiDoc;

/// `?preview=1` (list thumbnail) and `?download=1` (force attachment).
#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ContentQuery {
    /// `1`: list preview (thumbnail when available, cacheable, not audited).
    preview: Option<String>,
    /// `1`: always download as `application/octet-stream`.
    download: Option<String>,
}

impl ContentQuery {
    fn preview(&self) -> bool {
        self.preview.as_deref() == Some("1")
    }

    fn download(&self) -> bool {
        self.download.as_deref() == Some("1")
    }
}

const PRIVATE_NO_CACHE: &str = "private, no-cache";
const PREVIEW_CACHE: &str = "private, max-age=300, stale-while-revalidate=600";
const SANDBOX: &str = "sandbox; default-src 'none'";

fn empty(status: StatusCode) -> Response {
    status.into_response()
}

fn access_user(user: Option<&anticloud_core::session::AuthUser>) -> Option<AccessUser<'_>> {
    user.map(|u| AccessUser {
        id: &u.id,
        role: u.role,
    })
}

/// Value of the named cookie across all `Cookie` headers.
fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(n, v)| (n == name).then_some(v))
}

/// Stream an object body into a response body.
fn stream_body(stream: ByteStream) -> Body {
    Body::from_stream(futures::stream::unfold(stream, |mut s| async move {
        s.next().await.map(|chunk| (chunk, s))
    }))
}

/// Build a response from `(name, value)` pairs; values that are not valid header text are
/// skipped (they come from our own code, so this never happens in practice).
fn respond(status: StatusCode, headers: &[(&str, String)], body: Body) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    for (name, value) in headers {
        if let (Ok(name), Ok(value)) = (
            header::HeaderName::try_from(*name),
            HeaderValue::try_from(value.as_str()),
        ) {
            response.headers_mut().insert(name, value);
        }
    }
    response
}

fn content_headers(mime: &str, filename: &str, force_download: bool) -> Vec<(&'static str, String)> {
    ContentHeaders::for_content(mime, filename, force_download)
        .pairs()
        .into_iter()
        .map(|(name, value)| (name, value.to_owned()))
        .collect()
}

/// Single `Range` header against a known size (`parseRangeHeader`): `bytes=a-b`, `bytes=a-`
/// and suffix `bytes=-n`, clamped and inclusive. `None` for no usable range (absent,
/// malformed, multi-range or unsatisfiable): the whole body is served then.
fn parse_range(header: Option<&str>, size: u64) -> Option<(u64, u64)> {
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

/// File content (`GET /api/files/[id]`).
#[utoipa::path(
    get,
    path = "/api/files/{id}",
    security((), ("session_cookie" = [])),
    params(("id" = String, Path, description = "File id"), ContentQuery),
    responses(
        (status = 200, description = "Whole content"),
        (status = 206, description = "Requested byte range"),
        (status = 404, description = "Missing, not readable, or locked by a file password"),
        (status = 423, description = "Blocked by the antivirus gate", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "files"
)]
pub async fn file_content(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(id): Path<String>,
    Query(query): Query<ContentQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let ctx = &state.0;
    let unlock = cookie(&headers, &unlock_cookie_name(&id));
    let Some((file, _)) = readable_file(ctx, access_user(user.as_ref()), &id, unlock).await? else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let viewer = user.as_ref().map(|u| u.id.as_str());
    let is_preview = query.preview();
    if is_preview && let Some(response) = preview(&state, &file, viewer).await {
        return Ok(response);
    }
    assert_servable(
        ScanPolicy::from(ctx.config.as_ref()),
        ScannedContent::from(&file),
        viewer,
    )?;

    let size = u64::try_from(file.size).unwrap_or_default();
    let range = parse_range(headers.get(header::RANGE).and_then(|v| v.to_str().ok()), size);
    // One audit entry per view: media players re-request ranges while seeking. List previews
    // fire once per visible row and are never audited.
    if !is_preview && range.is_none_or(|(start, _)| start == 0) {
        let entry = AuditEntry::new(AuditAction::FileDownload)
            .target(AuditTarget::File, &file.id)
            .metadata(json!({ "displayName": file.display_name }));
        let entry = match viewer {
            Some(actor) => entry.actor(actor),
            None => entry,
        };
        record(&ctx.db, entry).await;
    }
    let mut pairs = content_headers(&file.mime_type, &file.display_name, query.download());
    let cache = if is_preview {
        PREVIEW_CACHE
    } else {
        PRIVATE_NO_CACHE
    };
    pairs.push(("Cache-Control", cache.to_owned()));
    pairs.push(("Accept-Ranges", "bytes".to_owned()));
    let Some((start, end)) = range else {
        let body = ctx.storage.get_stream(&file.object_key, None).await?;
        pairs.push(("Content-Length", size.to_string()));
        return Ok(respond(StatusCode::OK, &pairs, stream_body(body)));
    };
    let byte_range = ByteRange {
        start,
        end: Some(end),
    };
    let body = ctx.storage.get_stream(&file.object_key, Some(byte_range)).await?;
    pairs.push(("Content-Length", (end - start + 1).to_string()));
    pairs.push(("Content-Range", format!("bytes {start}-{end}/{size}")));
    Ok(respond(StatusCode::PARTIAL_CONTENT, &pairs, stream_body(body)))
}

/// `?preview=1` short cuts: scan-blocked content answers `404` (the list falls back to its type
/// icon), a thumbnail is served when there is one, and an image original above
/// [`PREVIEW_ORIGINAL_MAX_BYTES`] answers `404`. `None`: serve the original like a normal
/// request, without an audit entry.
async fn preview(state: &AppState, file: &File, viewer: Option<&str>) -> Option<Response> {
    let ctx = &state.0;
    let policy = ScanPolicy::from(ctx.config.as_ref());
    if scan_block(policy, ScannedContent::from(file), viewer).is_some() {
        return Some(empty(StatusCode::NOT_FOUND));
    }
    if let Some(thumb) = &file.thumbnail_key
        && let Ok(body) = ctx.storage.get_stream(thumb, None).await
    {
        let pairs = [
            ("Content-Type", "image/webp".to_owned()),
            ("Content-Disposition", "inline".to_owned()),
            ("X-Content-Type-Options", "nosniff".to_owned()),
            ("Content-Security-Policy", SANDBOX.to_owned()),
            ("Cache-Control", PREVIEW_CACHE.to_owned()),
        ];
        return Some(respond(StatusCode::OK, &pairs, stream_body(body)));
    }
    (file.mime_type.starts_with("image/") && file.size > PREVIEW_ORIGINAL_MAX_BYTES)
        .then(|| empty(StatusCode::NOT_FOUND))
}

/// A historical version (`GET /api/files/[id]/versions/[versionId]`), for signed-in callers
/// who can read the live file.
#[utoipa::path(
    get,
    path = "/api/files/{id}/versions/{version_id}",
    security((), ("session_cookie" = [])),
    params(
        ("id" = String, Path, description = "File id"),
        ("version_id" = String, Path, description = "Version id"),
        ContentQuery
    ),
    responses(
        (status = 200, description = "Version content"),
        (status = 404, description = "Missing version or no access"),
        (status = 423, description = "Blocked by the antivirus gate", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "files"
)]
pub async fn version_content(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path((id, version_id)): Path<(String, String)>,
    Query(query): Query<ContentQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let ctx = &state.0;
    let Some(user) = user else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let unlock = cookie(&headers, &unlock_cookie_name(&id));
    let caller = AccessUser {
        id: &user.id,
        role: user.role,
    };
    let Some((version, display_name)) = readable_version(ctx, caller, &id, &version_id, unlock).await? else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let policy = ScanPolicy::from(ctx.config.as_ref());
    assert_servable(policy, ScannedContent::from(&version), Some(&user.id))?;
    let entry = AuditEntry::new(AuditAction::FileVersionDownload)
        .actor(&user.id)
        .target(AuditTarget::File, &id)
        .metadata(json!({ "version": version.version }));
    record(&ctx.db, entry).await;

    let filename = format!("v{} - {display_name}", version.version);
    let mut pairs = content_headers(&version.mime_type, &filename, query.download());
    pairs.push(("Content-Length", version.size.to_string()));
    pairs.push(("Cache-Control", PRIVATE_NO_CACHE.to_owned()));
    let body = ctx.storage.get_stream(&version.object_key, None).await?;
    Ok(respond(StatusCode::OK, &pairs, stream_body(body)))
}

/// Public permanent link (`GET /api/files/p/[token]`): the token is the credential, but the
/// file's current state is re-checked on every request.
#[utoipa::path(
    get,
    path = "/api/files/p/{token}",
    security(()),
    params(("token" = String, Path, description = "Permanent URL token"), ContentQuery),
    responses(
        (status = 200, description = "File content"),
        (status = 404, description = "Unknown token, or the file is no longer public"),
        (status = 423, description = "Blocked by the antivirus gate", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "files"
)]
pub async fn permanent_content(
    State(state): State<AppState>,
    Path(token): Path<String>,
    Query(query): Query<ContentQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let ctx = &state.0;
    let unlock = |file_id: &str| cookie(&headers, &unlock_cookie_name(file_id)).map(str::to_owned);
    let Some(file) = permanent_file(ctx, &token, unlock).await? else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    assert_servable(
        ScanPolicy::from(ctx.config.as_ref()),
        ScannedContent::from(&file),
        None,
    )?;
    let entry = AuditEntry::new(AuditAction::FilePermanentUrlServe)
        .target(AuditTarget::File, &file.id)
        .metadata(json!({ "displayName": file.display_name }));
    record(&ctx.db, entry).await;

    let cache = if file.access_password_hash.is_some() {
        PRIVATE_NO_CACHE
    } else {
        "public, max-age=300, stale-while-revalidate=60"
    };
    let mut pairs = content_headers(&file.mime_type, &file.display_name, query.download());
    pairs.push(("Content-Length", file.size.to_string()));
    pairs.push(("Cache-Control", cache.to_owned()));
    let body = ctx.storage.get_stream(&file.object_key, None).await?;
    Ok(respond(StatusCode::OK, &pairs, stream_body(body)))
}

/// `POST /api/files/bulk-download` body (`bulkDownloadSchema`).
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BulkDownloadBody {
    /// Files to archive, at most 1000; duplicates are dropped.
    #[validate(length(max = 1000, message = "Select at most 1000 files to download at once"))]
    file_ids: Vec<String>,
}

/// The answer for more than 50 files: the archive is built by a `BULK_ARCHIVE` job.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BulkDownloadQueued {
    /// Always `true`: the archive is built in the background.
    #[serde(rename = "async")]
    queued: bool,
    /// The job to poll; its ZIP is then served by `GET /api/jobs/{id}/download`.
    job_id: String,
    /// Text for the client.
    message: &'static str,
}

/// Download a selection of files as one ZIP (`POST /api/files/bulk-download`).
///
/// Up to 50 files stream back at once as `archive.zip`; more are queued as a `BULK_ARCHIVE`
/// job (JSON answer). Files the caller may not read, flagged or unscanned content and missing
/// objects are listed as EXCLUDED in the archive's `manifest.txt`; password-protected files
/// this browser has not unlocked are left out up front.
#[utoipa::path(
    post,
    path = "/api/files/bulk-download",
    security(("session_cookie" = [])),
    request_body = BulkDownloadBody,
    responses(
        (status = 200, description = "archive.zip (up to 50 files) or this JSON", body = BulkDownloadQueued),
        (status = 400, description = "No files, too many, or all password protected"),
        (status = 401, description = "Not signed in"),
    ),
    tag = "files"
)]
pub async fn bulk_download(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    headers: HeaderMap,
    ValidJson(body): ValidJson<BulkDownloadBody>,
) -> ApiResult<Response> {
    let caller = AccessUser {
        id: &user.id,
        role: user.role,
    };
    let unlock = |file_id: &str| cookie(&headers, &unlock_cookie_name(file_id)).map(str::to_owned);
    match start_bulk_download(&state.0, caller, body.file_ids, &unlock).await? {
        BulkDownload::Queued { job_id } => Ok(Json(BulkDownloadQueued {
            queued: true,
            job_id,
            message: "Archive job queued. Please poll status.",
        })
        .into_response()),
        BulkDownload::Stream(zip) => {
            let pairs = [
                ("Content-Type", "application/zip".to_owned()),
                (
                    "Content-Disposition",
                    "attachment; filename=\"archive.zip\"".to_owned(),
                ),
            ];
            Ok(respond(StatusCode::OK, &pairs, Body::from_stream(zip)))
        }
    }
}

/// The ZIP of a finished bulk download (`GET /api/jobs/[id]/download`), for its requester or
/// a SUPERADMIN.
#[utoipa::path(
    get,
    path = "/api/jobs/{id}/download",
    security(("session_cookie" = [])),
    params(("id" = String, Path, description = "Job id")),
    responses(
        (status = 200, description = "ZIP archive", content_type = "application/zip"),
        (status = 401, description = "Not signed in"),
        (status = 404, description = "Missing, foreign, unfinished or cleaned-up archive"),
    ),
    tag = "jobs"
)]
pub async fn job_download(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let ctx = &state.0;
    let Some(user) = user else {
        return Ok(empty(StatusCode::UNAUTHORIZED));
    };
    let Some(archive) = job_archive(&ctx.db, &user.id, user.role, &id).await? else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let Some(stat) = ctx.storage.stat(&archive.key).await.ok().flatten() else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let body = ctx.storage.get_stream(&archive.key, None).await?;
    let filename = format!("archive-{}.zip", archive.created_at.format("%Y-%m-%d"));
    let pairs = [
        ("Content-Type", "application/zip".to_owned()),
        ("Content-Length", stat.size.to_string()),
        (
            "Content-Disposition",
            format!("attachment; filename=\"{filename}\""),
        ),
        ("X-Content-Type-Options", "nosniff".to_owned()),
        ("Cache-Control", "private, no-store".to_owned()),
    ];
    Ok(respond(StatusCode::OK, &pairs, stream_body(body)))
}

/// A user's profile picture (`GET /api/avatars/[userId]`), for any signed-in user. The URL
/// carries a `?v=` version, so it is cached as immutable.
#[utoipa::path(
    get,
    path = "/api/avatars/{user_id}",
    security(("session_cookie" = [])),
    params(("user_id" = String, Path, description = "User id")),
    responses(
        (status = 200, description = "WebP avatar", content_type = "image/webp"),
        (status = 401, description = "Not signed in"),
        (status = 404, description = "No avatar"),
    ),
    tag = "account"
)]
pub async fn avatar(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(user_id): Path<String>,
) -> ApiResult<Response> {
    let ctx = &state.0;
    if user.is_none() {
        return Ok(empty(StatusCode::UNAUTHORIZED));
    }
    let Some(key) = avatar_key(&ctx.db, &user_id).await? else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let Ok(body) = ctx.storage.get_stream(&key, None).await else {
        return Ok(empty(StatusCode::NOT_FOUND));
    };
    let pairs = [
        ("Content-Type", "image/webp".to_owned()),
        ("X-Content-Type-Options", "nosniff".to_owned()),
        ("Content-Security-Policy", SANDBOX.to_owned()),
        ("Cache-Control", "private, max-age=86400, immutable".to_owned()),
    ];
    Ok(respond(StatusCode::OK, &pairs, stream_body(body)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_follow_parse_range_header() {
        assert_eq!(parse_range(Some("bytes=0-99"), 1000), Some((0, 99)));
        assert_eq!(parse_range(Some(" bytes=500- "), 1000), Some((500, 999)));
        assert_eq!(parse_range(Some("bytes=-100"), 1000), Some((900, 999)));
        assert_eq!(parse_range(Some("bytes=-5000"), 1000), Some((0, 999)));
        assert_eq!(parse_range(Some("bytes=900-5000"), 1000), Some((900, 999)));
        for unusable in [
            None,
            Some("bytes=-"),
            Some("bytes=-0"),
            Some("bytes=1000-"),
            Some("bytes=5-4"),
            Some("bytes=0-1,5-6"),
            Some("items=0-1"),
            Some("bytes=a-b"),
        ] {
            assert_eq!(parse_range(unusable, 1000), None, "{unusable:?}");
        }
        assert_eq!(parse_range(Some("bytes=0-0"), 0), None);
    }

    #[test]
    fn cookies_are_read_across_headers() {
        let mut headers = HeaderMap::new();
        headers.append(header::COOKIE, HeaderValue::from_static("a=1; ac_file_x=abc"));
        headers.append(header::COOKIE, HeaderValue::from_static("b=2"));
        assert_eq!(cookie(&headers, "ac_file_x"), Some("abc"));
        assert_eq!(cookie(&headers, "b"), Some("2"));
        assert_eq!(cookie(&headers, "c"), None);
    }
}
