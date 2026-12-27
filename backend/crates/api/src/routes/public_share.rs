//! Public share-link routes, no session (R7.5): the landing-page data, opening a gated link,
//! emailed codes, the shared bytes and folder ZIPs. Replaces `/api/s/[token]`,
//! `/api/s/[token]/zip`, `openShareLink`, `sendShareOtp` and the `/s/[token]` page loader.
//!
//! All of them are token routes, throttled per client address by the edge middleware.

use anticloud_core::content_headers::ContentHeaders;
use anticloud_core::share_links::{
    self, GrantCookie, OpenInput, PageQuery, PublicResult, PublicShareView, Refusal, RequestUploadHeaders,
    RequestUploaded, SharedBytes, SharedZip, Visitor,
};
use anticloud_core::zip::zip_content_disposition;
use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde::Deserialize;
use tokio_util::io::ReaderStream;
use validator::Validate;

use super::share_links::request_origin;
use super::uploads::{body_reader, decoded, header_str};
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, ValidQuery};

/// Public share routes that answer quickly (under the request deadline).
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/public/share/{token}", get(landing))
        .route("/api/s/{token}/open", post(open))
        .route("/api/s/{token}/otp", post(send_otp))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(landing, open, send_otp, content, zip, upload))]
pub(crate) struct ApiDoc;

/// Public share routes whose bodies stream for as long as the transfer takes: shared bytes,
/// folder ZIPs and request-link uploads (mounted outside the request deadline).
pub fn streaming_router() -> Router<AppState> {
    Router::new()
        .route("/api/s/{token}", get(content))
        .route("/api/s/{token}/zip", get(zip))
        .route("/api/s/{token}/upload", post(upload))
        .layer(DefaultBodyLimit::disable())
}

/// All `Cookie` headers as one line.
fn cookie_header(headers: &HeaderMap) -> String {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect::<Vec<_>>()
        .join("; ")
}

fn user_agent(headers: &HeaderMap) -> Option<&str> {
    headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok())
}

/// `?dir=` / `?file=` of the landing page and the ZIP route.
#[derive(Debug, Default, Deserialize, Validate)]
struct PageParams {
    #[validate(length(max = 4096, message = "Input is too long"))]
    dir: Option<String>,
    #[validate(length(max = 256, message = "Input is too long"))]
    file: Option<String>,
}

/// `?file=` / `?preview=1` of the content route.
#[derive(Debug, Default, Deserialize, Validate)]
struct ContentParams {
    #[validate(length(max = 256, message = "Input is too long"))]
    file: Option<String>,
    #[validate(length(max = 8, message = "Input is too long"))]
    preview: Option<String>,
}

/// Landing-page data: why the link is unavailable, its gate, or its content.
#[utoipa::path(get, path = "/api/v1/public/share/{token}", tag = "public-share", security(()),
    params(("token" = String, Path), ("dir" = Option<String>, Query), ("file" = Option<String>, Query)),
    responses((status = 200, body = PublicShareView)))]
async fn landing(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(token): Path<String>,
    ValidQuery(params): ValidQuery<PageParams>,
) -> ApiResult<axum::Json<PublicShareView>> {
    let cookies = cookie_header(&headers);
    let visitor = Visitor {
        ip: &ip,
        user_agent: user_agent(&headers),
        cookies: &cookies,
    };
    let query = PageQuery {
        dir: params.dir.as_deref(),
        file: params.file.as_deref(),
    };
    Ok(axum::Json(
        share_links::public_share_view(&state.0, visitor, &token, query).await?,
    ))
}

/// Body of `POST /api/s/{token}/open` (`openSchema` without the token). Read leniently: a
/// malformed body is the action's `"Invalid request."` answer, not a `400`.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct OpenBody {
    /// Password of a protected link.
    pub password: Option<String>,
    /// Emailed 6-digit code.
    pub code: Option<String>,
}

/// `Set-Cookie` of a grant: `HttpOnly; SameSite=Lax; Path=/`, `Secure` on HTTPS origins.
fn grant_header(grant: &GrantCookie) -> Option<HeaderValue> {
    let secure = if grant.secure { "; Secure" } else { "" };
    let cookie = format!(
        "{}={}; Max-Age={}; Path=/; HttpOnly{secure}; SameSite=Lax",
        grant.name, grant.value, grant.max_age
    );
    HeaderValue::from_str(&cookie).ok()
}

/// Open a gated link in this browser (`openShareLink`); sets the grant cookie on success.
/// Always `200 { ok, message? }`, like the server action.
#[utoipa::path(post, path = "/api/s/{token}/open", tag = "public-share", security(()),
    params(("token" = String, Path)), request_body = OpenBody, responses((status = 200, body = PublicResult)))]
async fn open(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(token): Path<String>,
    body: Bytes,
) -> ApiResult<Response> {
    let parsed: Option<OpenBody> = if body.is_empty() {
        Some(OpenBody::default())
    } else {
        serde_json::from_slice(&body).ok()
    };
    let cookies = cookie_header(&headers);
    let visitor = Visitor {
        ip: &ip,
        user_agent: user_agent(&headers),
        cookies: &cookies,
    };
    let input = parsed.map_or_else(OpenInput::default, |b| OpenInput {
        token,
        password: b.password,
        code: b.code,
    });
    let origin = request_origin(&state, &headers);
    let outcome = share_links::open_share_link(&state.0, visitor, &origin, input).await?;
    let mut response = axum::Json(outcome.result).into_response();
    if let Some(cookie) = outcome.grant.as_ref().and_then(grant_header) {
        response.headers_mut().append(header::SET_COOKIE, cookie);
    }
    Ok(response)
}

/// Email a one-time code to an OTP link's recipient (`sendShareOtp`).
#[utoipa::path(post, path = "/api/s/{token}/otp", tag = "public-share", security(()),
    params(("token" = String, Path)), responses((status = 200, body = PublicResult)))]
async fn send_otp(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(token): Path<String>,
) -> ApiResult<axum::Json<PublicResult>> {
    let cookies = cookie_header(&headers);
    let visitor = Visitor {
        ip: &ip,
        user_agent: user_agent(&headers),
        cookies: &cookies,
    };
    Ok(axum::Json(
        share_links::send_share_otp(&state.0, visitor, &token).await?,
    ))
}

/// The status with a short page, since a visitor follows these addresses as plain links; plus
/// `Retry-After` on 429.
fn refusal(refusal: Refusal) -> Response {
    let status = StatusCode::from_u16(refusal.status()).unwrap_or(StatusCode::NOT_FOUND);
    let message = match refusal {
        Refusal::NotFound => "This file is not available, or there is nothing to download.",
        Refusal::Gone => "This link has ended, or its downloads are used up.",
        Refusal::Unauthorized => "Open the share link again before you download.",
        Refusal::Forbidden => "The owner has turned off downloads for this link.",
        Refusal::Unsupported => "This file cannot be shown in the browser.",
        Refusal::RateLimited(_) => "Too many downloads. Wait a moment, then try again.",
    };
    let page = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\">\
        <meta name=\"viewport\" content=\"width=device-width\"><title>Anticloud</title>\
        <p>{message}</p><p>Use your browser's Back button to return.</p></html>"
    );
    let mut response = (status, axum::response::Html(page)).into_response();
    private_headers(response.headers_mut());
    if let Refusal::RateLimited(seconds) = refusal {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from(seconds));
    }
    response
}

/// Headers every shared payload carries: private, never cached, no referrer, not indexed.
fn private_headers(headers: &mut HeaderMap) {
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-store"),
    );
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert("x-robots-tag", HeaderValue::from_static("noindex"));
}

fn bytes_response(shared: SharedBytes) -> Response {
    let SharedBytes {
        file,
        preview,
        range,
        body,
    } = shared;
    let content = ContentHeaders::for_content(&file.mime_type, &file.display_name, !preview);
    let mut response = Body::from_stream(ReaderStream::new(body.into_async_read())).into_response();
    let headers = response.headers_mut();
    for (name, value) in content.pairs() {
        if let Ok(value) = HeaderValue::from_str(value) {
            headers.insert(name, value);
        }
    }
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(file.size));
    if preview {
        headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    if let Some((start, end)) = range {
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(end - start + 1));
        if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{}", file.size)) {
            headers.insert(header::CONTENT_RANGE, value);
        }
    }
    private_headers(headers);
    if range.is_some() {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
    }
    response
}

/// The file of a FILE link, or `?file=` of a FOLDER link: inline with `?preview=1`,
/// otherwise a counted download.
#[utoipa::path(get, path = "/api/s/{token}", tag = "public-share", security(()),
    params(("token" = String, Path), ("file" = Option<String>, Query), ("preview" = Option<String>, Query)),
    responses((status = 200, description = "File bytes"),
        (status = 206, description = "Requested byte range of a preview"), (status = 401), (status = 403), (status = 404),
        (status = 410), (status = 415), (status = 423)))]
async fn content(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(token): Path<String>,
    ValidQuery(params): ValidQuery<ContentParams>,
) -> ApiResult<Response> {
    let cookies = cookie_header(&headers);
    let visitor = Visitor {
        ip: &ip,
        user_agent: user_agent(&headers),
        cookies: &cookies,
    };
    let preview = params.preview.as_deref() == Some("1");
    let range = header_str(&headers, "range");
    let outcome =
        share_links::shared_file_bytes(&state.0, visitor, &token, params.file.as_deref(), preview, range)
            .await?;
    Ok(outcome.map_or_else(refusal, bytes_response))
}

fn zip_response(shared: SharedZip) -> Response {
    let mut response = Body::from_stream(shared.body).into_response();
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    if let Ok(disposition) = HeaderValue::from_str(&zip_content_disposition(&shared.name)) {
        headers.insert(header::CONTENT_DISPOSITION, disposition);
    }
    private_headers(headers);
    response
}

/// A FOLDER link's folder (or `?dir=` subfolder) as one streamed ZIP.
#[utoipa::path(get, path = "/api/s/{token}/zip", tag = "public-share", security(()),
    params(("token" = String, Path), ("dir" = Option<String>, Query)),
    responses((status = 200, description = "ZIP stream"), (status = 400), (status = 401), (status = 403),
        (status = 404), (status = 410), (status = 429)))]
async fn zip(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(token): Path<String>,
    ValidQuery(params): ValidQuery<PageParams>,
) -> ApiResult<Response> {
    let cookies = cookie_header(&headers);
    let visitor = Visitor {
        ip: &ip,
        user_agent: user_agent(&headers),
        cookies: &cookies,
    };
    let outcome = share_links::shared_folder_zip(&state.0, visitor, &token, params.dir.as_deref()).await?;
    Ok(outcome.map_or_else(refusal, zip_response))
}

/// Anonymous upload into a REQUEST link's folder. The body is the raw file (streamed, never
/// buffered); headers: `Content-Length` (required), `X-Display-Name` (URI-encoded, required),
/// `Content-Type`, `X-Uploader-Name` (URI-encoded, optional, shown to the owner).
#[utoipa::path(post, path = "/api/s/{token}/upload", operation_id = "upload_to_share_link", tag = "public-share", security(()),
    params(("token" = String, Path)),
    request_body(content = Vec<u8>, content_type = "application/octet-stream"),
    responses((status = 201, body = RequestUploaded), (status = 400), (status = 401), (status = 404),
        (status = 429)))]
async fn upload(
    State(state): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(token): Path<String>,
    body: Body,
) -> ApiResult<(StatusCode, axum::Json<RequestUploaded>)> {
    let cookies = cookie_header(&headers);
    let visitor = Visitor {
        ip: &ip,
        user_agent: user_agent(&headers),
        cookies: &cookies,
    };
    let (display_name, uploader_name) = (
        decoded(&headers, "x-display-name"),
        decoded(&headers, "x-uploader-name"),
    );
    let meta = RequestUploadHeaders {
        content_length: header_str(&headers, "content-length"),
        display_name: display_name.as_deref(),
        content_type: header_str(&headers, "content-type"),
        uploader_name: uploader_name.as_deref(),
    };
    let stored = share_links::request_upload(&state.0, visitor, &token, meta, body_reader(body)).await?;
    Ok((StatusCode::CREATED, axum::Json(stored)))
}
