//! Byte routes that store content (R4.4): new uploads, content replacement and avatars.
//!
//! The request body streams straight into storage (see `core::content`), so memory stays
//! bounded at a 2 GiB upload. These routes are mounted outside the 30 s request deadline; a
//! client that stops sending for [`IDLE_READ_TIMEOUT`] fails the upload instead (slowloris).
//! The CSRF origin check of the edge middleware covers them like every mutating route.

use std::io;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use anticloud_core::access::AccessUser;
use anticloud_core::content::{
    AVATAR_MAX_BYTES, ReplaceRequest, UploadMeta, UploadedFile, check_avatar_request, clear_avatar,
    replace_file, set_avatar, upload_file,
};
use anticloud_core::error::{AppError, AppErrorCode};
use anticloud_core::file_password::unlock_cookie_name;
use anticloud_core::rate_limit::{REPLACE_RATE_LIMIT, UPLOAD_RATE_LIMIT};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{post, put};
use axum::{Json, Router};
use futures::TryStreamExt;
use percent_encoding::percent_decode_str;
use serde::Serialize;
use tokio::io::{AsyncRead, ReadBuf};
use tokio::time::{Instant, Sleep, sleep};
use tokio_util::io::StreamReader;

use crate::AppState;
use crate::error::ApiError;
use crate::extract::{ClientIp, CurrentUser, cookie};

/// An upload that receives no bytes for this long is aborted.
pub const IDLE_READ_TIMEOUT: Duration = Duration::from_secs(60);

/// Upload routes, with the body size limit lifted (sizes are checked against
/// `Content-Length` and enforced while streaming).
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/files/upload", post(upload))
        .route("/api/files/{id}/replace", put(replace))
        .route("/api/account/avatar", post(avatar_upload).delete(avatar_remove))
        .layer(DefaultBodyLimit::disable())
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(upload, replace, avatar_upload, avatar_remove))]
pub(crate) struct ApiDoc;

/// A header as text.
pub(crate) fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// `decodeHeader`: names arrive URI-encoded because headers cannot carry raw non-ASCII; a
/// value that does not decode is used as sent.
pub(crate) fn decoded(headers: &HeaderMap, name: &str) -> Option<String> {
    let raw = header_str(headers, name)?;
    Some(
        percent_decode_str(raw)
            .decode_utf8()
            .map_or_else(|_| raw.to_owned(), std::borrow::Cow::into_owned),
    )
}

/// The request body as a reader that fails after [`IDLE_READ_TIMEOUT`] without data.
pub(crate) fn body_reader(body: Body) -> IdleTimeout<impl AsyncRead + Unpin + Send> {
    let stream = body.into_data_stream().map_err(io::Error::other);
    IdleTimeout::new(StreamReader::new(stream), IDLE_READ_TIMEOUT)
}

/// An error response; `429` carries `Retry-After` like the TS routes.
fn error_response(err: AppError, retry_after: Option<u64>) -> Response {
    let rate_limited = err.code() == AppErrorCode::RateLimited;
    let mut response = ApiError(err).into_response();
    if rate_limited && let Some(seconds) = retry_after {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    }
    response
}

fn access(user: &anticloud_core::session::AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: &user.id,
        role: user.role,
    }
}

/// Upload a new file (`POST /api/files/upload`). Raw body; metadata in headers:
/// `Content-Length` (required), `X-Display-Name`, `Content-Type`, `X-Folder-Path`,
/// `X-Visibility`, `X-File-Password`, `X-Expires-At`.
#[utoipa::path(
    post,
    path = "/api/files/upload",
    request_body(content = Vec<u8>, content_type = "application/octet-stream", description = "Raw file bytes"),
    params(
        ("Content-Length" = u64, Header, description = "Exact body size, at most 2 GiB"),
        ("X-Display-Name" = String, Header, description = "URI-encoded file name"),
        ("X-Folder-Path" = Option<String>, Header, description = "URI-encoded folder path, default /"),
        ("X-Visibility" = Option<String>, Header, description = "PUBLIC or PRIVATE (default)"),
        ("X-File-Password" = Option<String>, Header, description = "URI-encoded access password"),
        ("X-Expires-At" = Option<String>, Header, description = "Future ISO-8601 UTC expiry"),
    ),
    responses(
        (status = 201, description = "Stored", body = UploadedFile),
        (status = 400, description = "Invalid metadata, size, content type or quota exceeded", body = anticloud_core::error::ApiErrorBody),
        (status = 401, description = "Not signed in", body = anticloud_core::error::ApiErrorBody),
        (status = 403, description = "Folder does not accept uploads from the caller", body = anticloud_core::error::ApiErrorBody),
        (status = 429, description = "Too many uploads", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "files"
)]
pub async fn upload(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let meta = || {
        UploadMeta::parse(
            decoded(&headers, "x-display-name").as_deref(),
            header_str(&headers, "content-type"),
            decoded(&headers, "x-folder-path").as_deref(),
            header_str(&headers, "x-visibility"),
            decoded(&headers, "x-file-password").as_deref(),
            header_str(&headers, "x-expires-at"),
        )
    };
    let length = header_str(&headers, "content-length");
    match upload_file(&state.0, access(&user), &ip, length, meta, body_reader(body)).await {
        Ok(file) => (StatusCode::CREATED, Json(file)).into_response(),
        Err(err) => error_response(err, Some(UPLOAD_RATE_LIMIT.window_seconds)),
    }
}

/// Response of a replace.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct Replaced {
    /// File id.
    id: String,
    /// New version number.
    version: i32,
}

/// Upload new content for an existing file (`PUT /api/files/[id]/replace`); the previous
/// binary is kept as a version. EDITOR or above; read-only files answer `423`.
#[utoipa::path(
    put,
    path = "/api/files/{id}/replace",
    request_body(content = Vec<u8>, content_type = "application/octet-stream", description = "Raw file bytes"),
    params(
        ("id" = String, Path, description = "File id"),
        ("Content-Length" = u64, Header, description = "Exact body size, at most 2 GiB"),
    ),
    responses(
        (status = 200, description = "Replaced", body = Replaced),
        (status = 400, description = "Invalid size, content type or quota exceeded", body = anticloud_core::error::ApiErrorBody),
        (status = 403, description = "The file's password has not been entered", body = anticloud_core::error::ApiErrorBody),
        (status = 404, description = "Missing file or caller below EDITOR", body = anticloud_core::error::ApiErrorBody),
        (status = 409, description = "Concurrent replace", body = anticloud_core::error::ApiErrorBody),
        (status = 423, description = "File is read-only", body = anticloud_core::error::ApiErrorBody),
        (status = 429, description = "Too many uploads", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "files"
)]
pub async fn replace(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let request = ReplaceRequest {
        file_id: &id,
        actor: access(&user),
        actor_name: &user.name,
        ip: &ip,
        content_length: header_str(&headers, "content-length"),
        content_type: header_str(&headers, "content-type"),
        unlock_cookie: cookie(&headers, &unlock_cookie_name(&id)),
    };
    match replace_file(&state.0, request, body_reader(body)).await {
        Ok(version) => Json(Replaced { id, version }).into_response(),
        Err(err) => error_response(err, Some(REPLACE_RATE_LIMIT.window_seconds)),
    }
}

/// Response of an avatar upload.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct AvatarImage {
    /// New `image` URL of the user (`/api/avatars/<id>?v=<ms>`).
    image: String,
}

/// Upload a profile picture (`POST /api/account/avatar`): PNG, JPEG, WebP or GIF up to
/// 5 MiB, re-encoded to a 256×256 WebP.
#[utoipa::path(
    post,
    path = "/api/account/avatar",
    request_body(content = Vec<u8>, content_type = "image/png", description = "Raw image bytes"),
    responses(
        (status = 200, description = "Stored", body = AvatarImage),
        (status = 400, description = "Not an accepted or valid image, or too large", body = anticloud_core::error::ApiErrorBody),
        (status = 401, description = "Not signed in", body = anticloud_core::error::ApiErrorBody),
        (status = 429, description = "Too many avatar changes", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "account"
)]
pub async fn avatar_upload(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    headers: HeaderMap,
    body: Body,
) -> Response {
    let ctx = &state.0;
    let checked = check_avatar_request(
        ctx,
        &user.id,
        header_str(&headers, "content-type"),
        header_str(&headers, "content-length"),
    )
    .await;
    if let Err(err) = checked {
        return error_response(err, None);
    }
    let Ok(bytes) = axum::body::to_bytes(body, AVATAR_MAX_BYTES + 1).await else {
        return error_response(AppError::bad_request("Image must be 5 MB or smaller"), None);
    };
    match set_avatar(ctx, &user.id, bytes.to_vec()).await {
        Ok(image) => Json(AvatarImage { image }).into_response(),
        Err(err) => error_response(err, None),
    }
}

/// Remove the profile picture (`DELETE /api/account/avatar`).
#[utoipa::path(
    delete,
    path = "/api/account/avatar",
    responses(
        (status = 204, description = "Removed"),
        (status = 401, description = "Not signed in", body = anticloud_core::error::ApiErrorBody),
    ),
    tag = "account"
)]
pub async fn avatar_remove(State(state): State<AppState>, CurrentUser(user): CurrentUser) -> Response {
    match clear_avatar(&state.0, &user.id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => error_response(err, None),
    }
}

/// Fails a read with `TimedOut` when the inner reader produced nothing for `idle`.
pub struct IdleTimeout<R> {
    inner: R,
    idle: Duration,
    deadline: Pin<Box<Sleep>>,
}

impl<R> IdleTimeout<R> {
    fn new(inner: R, idle: Duration) -> Self {
        Self {
            inner,
            idle,
            deadline: Box::pin(sleep(idle)),
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for IdleTimeout<R> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let this = &mut *self;
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(result) => {
                let next = Instant::now() + this.idle;
                this.deadline.as_mut().reset(next);
                Poll::Ready(result)
            }
            Poll::Pending => match this.deadline.as_mut().poll(cx) {
                Poll::Ready(()) => Poll::Ready(Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "upload stalled: no data received",
                ))),
                Poll::Pending => Poll::Pending,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn idle_reads_time_out() {
        struct Stalled;
        impl AsyncRead for Stalled {
            fn poll_read(
                self: Pin<&mut Self>,
                _: &mut Context<'_>,
                _: &mut ReadBuf<'_>,
            ) -> Poll<io::Result<()>> {
                Poll::Pending
            }
        }
        let mut reader = IdleTimeout::new(Stalled, Duration::from_millis(50));
        let mut buf = [0u8; 8];
        let err = tokio::io::AsyncReadExt::read(&mut reader, &mut buf)
            .await
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
    }

    #[test]
    fn headers_are_uri_decoded_with_raw_fallback() {
        let mut headers = HeaderMap::new();
        headers.insert("x-display-name", HeaderValue::from_static("r%C3%A9sum%C3%A9.pdf"));
        headers.insert("x-folder-path", HeaderValue::from_static("/plain"));
        assert_eq!(decoded(&headers, "x-display-name").as_deref(), Some("résumé.pdf"));
        assert_eq!(decoded(&headers, "x-folder-path").as_deref(), Some("/plain"));
        assert_eq!(decoded(&headers, "x-missing"), None);
    }
}
