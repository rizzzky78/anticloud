//! Share-link management for signed-in users (R7.4; replaces `actions/share-links.ts`).
//!
//! Each endpoint returns what the server action returned (`ShareLinkItem`, `{ linkId }`, …);
//! the R12 client wrapper rebuilds the `ActionResult`.
#![allow(
    clippy::option_option,
    reason = "absent vs null is the TS `!== undefined` distinction: keep the field vs clear it"
)]

use anticloud_core::model::ShareLinkKind;
use anticloud_core::share_links::{
    self, ControlsInput, CreateLinkInput, CreateTarget, LinkIdResult, LinkScope, ShareActivityItem,
    ShareByEmailInput, ShareByEmailResult, ShareLinkItem, origin_for_host,
};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Deserializer};
use utoipa::ToSchema;
use validator::{Validate, ValidationErrors};

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, CurrentUser, ValidJson, ValidQuery};

/// Share-link management routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/files/{id}/share-links", get(list_file_links))
        .route("/api/v1/share-links", get(list_folder_links).post(create))
        .route("/api/v1/share-links/email", post(share_by_email))
        .route("/api/v1/share-links/email-enabled", get(email_enabled))
        .route(
            "/api/v1/share-links/{id}",
            axum::routing::patch(update).delete(revoke),
        )
        .route("/api/v1/share-links/{id}/activity", get(activity))
        .route("/api/v1/share-links/{id}/resend", post(resend))
        .route("/api/v1/share-links/{id}/regenerate", post(regenerate))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(
    list_file_links,
    list_folder_links,
    activity,
    create,
    share_by_email,
    email_enabled,
    resend,
    update,
    regenerate,
    revoke
))]
pub(crate) struct ApiDoc;

/// The configured origin this request arrived on (`getRequestOrigin`), for share URLs.
pub(crate) fn request_origin(state: &AppState, headers: &HeaderMap) -> String {
    let host = headers
        .get("x-forwarded-host")
        .or_else(|| headers.get(axum::http::header::HOST))
        .and_then(|v| v.to_str().ok());
    origin_for_host(&state.0.config.app_origins(), host)
}

/// `Some(value)` for a present field, even when it is `null` (updates keep omitted fields).
fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Link controls (`linkControls`, `requestControls`); semantic checks run in the service with
/// the TS messages.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ControlsBody {
    /// Label (`""` clears it).
    pub label: Option<String>,
    /// ISO datetime in the future, or `null` for no expiry.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<String>)]
    pub expires_at: Option<Option<String>>,
    /// Password (`""` clears it).
    pub password: Option<String>,
    /// Download cap or `null`.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<i64>)]
    pub max_downloads: Option<Option<i64>>,
    /// Open cap or `null`.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<i64>)]
    pub max_views: Option<Option<i64>>,
    /// Allow downloads (`false` = view-only).
    pub allow_download: Option<bool>,
    /// Upload cap of a request link or `null`.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<i64>)]
    pub max_uploads: Option<Option<i64>>,
    /// Per-file upload cap in MiB or `null`.
    #[serde(default, deserialize_with = "present")]
    #[schema(value_type = Option<i64>)]
    pub max_upload_mb: Option<Option<i64>>,
    /// Accepted extensions of a request link.
    pub allowed_extensions: Option<Vec<String>>,
}

impl From<ControlsBody> for ControlsInput {
    fn from(b: ControlsBody) -> Self {
        Self {
            label: b.label,
            expires_at: b.expires_at,
            password: b.password,
            max_downloads: b.max_downloads,
            max_views: b.max_views,
            allow_download: b.allow_download,
            max_uploads: b.max_uploads,
            max_upload_mb: b.max_upload_mb,
            allowed_extensions: b.allowed_extensions,
        }
    }
}

impl Validate for ControlsBody {
    fn validate(&self) -> Result<(), ValidationErrors> {
        Ok(())
    }
}

/// `createShareLink` input (`createSchema`).
#[derive(Debug, Deserialize, ToSchema)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CreateShareLinkBody {
    /// A file.
    File {
        /// File id.
        #[serde(rename = "fileId")]
        file_id: String,
        /// Controls.
        #[serde(flatten)]
        controls: ControlsBody,
    },
    /// A folder subtree.
    Folder {
        /// Folder path.
        #[serde(rename = "folderPath")]
        folder_path: String,
        /// Controls.
        #[serde(flatten)]
        controls: ControlsBody,
    },
    /// An upload drop box into a folder.
    Request {
        /// Folder path.
        #[serde(rename = "folderPath")]
        folder_path: String,
        /// Controls.
        #[serde(flatten)]
        controls: ControlsBody,
    },
}

impl From<CreateShareLinkBody> for CreateLinkInput {
    fn from(body: CreateShareLinkBody) -> Self {
        let (target, controls) = match body {
            CreateShareLinkBody::File { file_id, controls } => (CreateTarget::File(file_id), controls),
            CreateShareLinkBody::Folder {
                folder_path,
                controls,
            } => (CreateTarget::Folder(folder_path), controls),
            CreateShareLinkBody::Request {
                folder_path,
                controls,
            } => (CreateTarget::Request(folder_path), controls),
        };
        Self {
            target,
            controls: controls.into(),
        }
    }
}

impl Validate for CreateShareLinkBody {
    fn validate(&self) -> Result<(), ValidationErrors> {
        Ok(())
    }
}

/// `shareByEmail` input (`shareByEmailSchema`).
#[derive(Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareByEmailBody {
    /// The link to create for each recipient.
    pub link: CreateShareLinkBody,
    /// Recipient addresses (1–20).
    pub emails: Vec<String>,
    /// Optional personal message.
    pub message: Option<String>,
    /// Require an emailed code to open.
    #[serde(default)]
    pub require_otp: bool,
}

impl Validate for ShareByEmailBody {
    fn validate(&self) -> Result<(), ValidationErrors> {
        Ok(())
    }
}

/// Folder link listing query (`listSchema`, folder variant).
#[derive(Debug, Deserialize, ToSchema, Validate)]
#[serde(rename_all = "camelCase")]
pub struct FolderLinksQuery {
    /// Folder path.
    #[validate(length(max = 4096, message = "Input is too long"))]
    pub folder_path: String,
    /// `FOLDER` or `REQUEST`.
    pub kind: FolderLinkKind,
}

/// Kinds of folder links.
#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FolderLinkKind {
    /// Browsable folder links.
    Folder,
    /// File requests.
    Request,
}

/// FILE links of a file (`listShareLinks` with `fileId`).
#[utoipa::path(get, path = "/api/v1/files/{id}/share-links", tag = "share-links",
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = Vec<ShareLinkItem>)))]
async fn list_file_links(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Json<Vec<ShareLinkItem>>> {
    let origin = request_origin(&state, &headers);
    Ok(Json(
        share_links::list_share_links(&state.0, &user, &origin, LinkScope::File(id)).await?,
    ))
}

/// FOLDER or REQUEST links of a folder (`listShareLinks` with `folderPath`).
#[utoipa::path(get, path = "/api/v1/share-links", tag = "share-links",
    params(("folderPath" = String, Query), ("kind" = String, Query, description = "FOLDER or REQUEST")),
    responses((status = 200, body = Vec<ShareLinkItem>)))]
async fn list_folder_links(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    headers: HeaderMap,
    ValidQuery(query): ValidQuery<FolderLinksQuery>,
) -> ApiResult<Json<Vec<ShareLinkItem>>> {
    let kind = match query.kind {
        FolderLinkKind::Folder => ShareLinkKind::Folder,
        FolderLinkKind::Request => ShareLinkKind::Request,
    };
    let scope = LinkScope::Folder {
        path: query.folder_path,
        kind,
    };
    let origin = request_origin(&state, &headers);
    Ok(Json(
        share_links::list_share_links(&state.0, &user, &origin, scope).await?,
    ))
}

/// Access log of a link (`getShareLinkActivity`).
#[utoipa::path(get, path = "/api/v1/share-links/{id}/activity", tag = "share-links",
    params(("id" = String, Path)), responses((status = 200, body = Vec<ShareActivityItem>)))]
async fn activity(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
) -> ApiResult<Json<Vec<ShareActivityItem>>> {
    Ok(Json(
        share_links::share_link_activity(&state.0, &user, &id).await?,
    ))
}

/// Create a link (`createShareLink`).
#[utoipa::path(post, path = "/api/v1/share-links", operation_id = "create_share_link", tag = "share-links",
    request_body = CreateShareLinkBody, responses((status = 200, body = ShareLinkItem)))]
async fn create(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    ValidJson(body): ValidJson<CreateShareLinkBody>,
) -> ApiResult<Json<ShareLinkItem>> {
    let origin = request_origin(&state, &headers);
    let item = share_links::create_share_link(&state.0, &user, &ip, &origin, body.into()).await?;
    Ok(Json(item))
}

/// One magic link per recipient, emailed (`shareByEmail`).
#[utoipa::path(post, path = "/api/v1/share-links/email", tag = "share-links",
    request_body = ShareByEmailBody, responses((status = 200, body = ShareByEmailResult)))]
async fn share_by_email(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    ValidJson(body): ValidJson<ShareByEmailBody>,
) -> ApiResult<Json<ShareByEmailResult>> {
    let origin = request_origin(&state, &headers);
    let input = ShareByEmailInput {
        link: body.link.into(),
        emails: body.emails,
        message: body.message,
        require_otp: body.require_otp,
    };
    Ok(Json(
        share_links::share_by_email(&state.0, &user, &ip, &origin, input).await?,
    ))
}

/// Whether this server can send share emails (`getShareEmailEnabled`).
#[utoipa::path(get, path = "/api/v1/share-links/email-enabled", tag = "share-links",
    responses((status = 200, body = bool)))]
async fn email_enabled(State(state): State<AppState>, CurrentUser(_user): CurrentUser) -> Json<bool> {
    Json(state.0.config.email_enabled())
}

/// Email a magic link again (`resendShareEmail`).
#[utoipa::path(post, path = "/api/v1/share-links/{id}/resend", tag = "share-links",
    params(("id" = String, Path)), responses((status = 200, body = LinkIdResult)))]
async fn resend(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Json<LinkIdResult>> {
    let origin = request_origin(&state, &headers);
    Ok(Json(
        share_links::resend_share_email(&state.0, &user, &origin, &id).await?,
    ))
}

/// Change a link's controls (`updateShareLink`).
#[utoipa::path(patch, path = "/api/v1/share-links/{id}", tag = "share-links",
    params(("id" = String, Path)), request_body = ControlsBody,
    responses((status = 200, body = ShareLinkItem)))]
async fn update(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<ControlsBody>,
) -> ApiResult<Json<ShareLinkItem>> {
    let origin = request_origin(&state, &headers);
    let item = share_links::update_share_link(&state.0, &user, &ip, &origin, &id, body.into()).await?;
    Ok(Json(item))
}

/// Replace a link's token (`regenerateShareLink`).
#[utoipa::path(post, path = "/api/v1/share-links/{id}/regenerate", tag = "share-links",
    params(("id" = String, Path)), responses((status = 200, body = ShareLinkItem)))]
async fn regenerate(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Json<ShareLinkItem>> {
    let origin = request_origin(&state, &headers);
    Ok(Json(
        share_links::regenerate_share_link(&state.0, &user, &ip, &origin, &id).await?,
    ))
}

/// Revoke a link (`revokeShareLink`).
#[utoipa::path(delete, path = "/api/v1/share-links/{id}", tag = "share-links",
    params(("id" = String, Path)), responses((status = 200, body = LinkIdResult)))]
async fn revoke(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<LinkIdResult>> {
    Ok(Json(
        share_links::revoke_share_link(&state.0, &user, &ip, &id).await?,
    ))
}
