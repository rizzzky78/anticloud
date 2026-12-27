//! Google Drive integration (R11.4; port of `actions/google-drive.ts`).
//!
//! Every route needs a signed-in caller and answers `404` while the integration is not
//! configured. Linking the Google account itself stays in Better-Auth (`linkSocial`).

use anticloud_core::drive::service::{
    self, Disconnected, DriveStatus, FileDriveLink, FileDriveState, Queued, SharingChoice,
};
use anticloud_core::files::FileIdResult;
use axum::extract::{Path, State};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use utoipa::{IntoParams, ToSchema};
use validator::Validate;

use super::files::access_user;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, CurrentUser, Guest, UnlockedFile, ValidJson, ValidQuery};

/// Drive routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/drive/status", get(status))
        .route("/api/v1/drive/retry-failed", post(retry_failed))
        .route("/api/v1/drive/disconnect", post(disconnect))
        .route("/api/v1/files/{id}/drive", get(file_state))
        .route("/api/v1/files/{id}/drive/link", post(link).delete(unlink))
        .route("/api/v1/files/{id}/drive/sharing", put(set_sharing))
        .route("/api/v1/files/{id}/drive/retry", post(retry))
}

/// OpenAPI paths and schemas of the Drive routes.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        status,
        retry_failed,
        disconnect,
        file_state,
        link,
        set_sharing,
        retry,
        unlink
    ),
    components(schemas(
        DriveStatus,
        Queued,
        Disconnected,
        DisconnectBody,
        FileDriveState,
        FileDriveLink,
        SharingBody,
        SharingChoice,
        FileIdResult
    ))
)]
pub(crate) struct ApiDoc;

/// `POST /api/v1/drive/disconnect` body.
#[derive(Debug, Deserialize, Validate, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DisconnectBody {
    /// Also delete the Drive copies.
    remove_copies: bool,
}

/// Body of the link and sharing routes.
#[derive(Debug, Deserialize, Validate, ToSchema)]
pub struct SharingBody {
    /// Who may open the Drive copy.
    sharing: SharingChoice,
}

/// `DELETE /api/v1/files/{id}/drive/link` query.
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct UnlinkQuery {
    /// Also delete the Drive copy.
    #[serde(default)]
    remove_copy: bool,
}

/// The caller's Drive account state.
#[utoipa::path(
    get,
    path = "/api/v1/drive/status",
    tag = "drive",
    responses((status = 200, body = DriveStatus), (status = 401), (status = 404, description = "Drive disabled"))
)]
pub async fn status(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
) -> ApiResult<Json<DriveStatus>> {
    Ok(Json(service::status(&ctx, &user.id).await?))
}

/// Re-queue every failed sync of the caller.
#[utoipa::path(
    post,
    path = "/api/v1/drive/retry-failed",
    tag = "drive",
    responses(
        (status = 200, body = Queued),
        (status = 400, description = "Google Drive not connected"),
        (status = 401),
        (status = 404, description = "Drive disabled"),
    )
)]
pub async fn retry_failed(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
) -> ApiResult<Json<Queued>> {
    Ok(Json(service::retry_failed(&ctx, &user.id).await?))
}

/// Disconnect Google Drive: optionally delete the copies, revoke the grant, unlink the account.
#[utoipa::path(
    post,
    path = "/api/v1/drive/disconnect",
    tag = "drive",
    request_body = DisconnectBody,
    responses((status = 200, body = Disconnected), (status = 401), (status = 404, description = "Drive disabled"))
)]
pub async fn disconnect(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
    ClientIp(ip): ClientIp,
    ValidJson(body): ValidJson<DisconnectBody>,
) -> ApiResult<Json<Disconnected>> {
    Ok(Json(
        service::disconnect(&ctx, &user.id, body.remove_copies, &ip).await?,
    ))
}

/// Drive state of a file (needs read access).
#[utoipa::path(
    get,
    path = "/api/v1/files/{id}/drive",
    tag = "drive",
    params(("id" = String, Path, description = "File id")),
    responses(
        (status = 200, body = FileDriveState),
        (status = 401),
        (status = 403),
        (status = 404, description = "File not found or Drive disabled"),
    )
)]
pub async fn file_state(
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Guest>,
    State(AppState(ctx)): State<AppState>,
    Path(file_id): Path<String>,
) -> ApiResult<Json<FileDriveState>> {
    Ok(Json(
        service::file_state(&ctx, access_user(&user), &file_id).await?,
    ))
}

/// Mirror one of the caller's own files to their Google Drive.
#[utoipa::path(
    post,
    path = "/api/v1/files/{id}/drive/link",
    tag = "drive",
    params(("id" = String, Path, description = "File id")),
    request_body = SharingBody,
    responses(
        (status = 200, body = FileIdResult),
        (status = 400, description = "Not connected, or public sharing of a password-protected file"),
        (status = 401),
        (status = 403, description = "Not the file's owner"),
        (status = 404, description = "File not found or Drive disabled"),
        (status = 409, description = "Already linked"),
    )
)]
pub async fn link(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidJson(body): ValidJson<SharingBody>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        service::link(&ctx, &user.id, &file_id, body.sharing, &ip).await?,
    ))
}

/// Switch the caller's Drive copy between private and public-link sharing.
#[utoipa::path(
    put,
    path = "/api/v1/files/{id}/drive/sharing",
    tag = "drive",
    params(("id" = String, Path, description = "File id")),
    request_body = SharingBody,
    responses(
        (status = 200, body = FileIdResult),
        (status = 400, description = "Public sharing of a password-protected file"),
        (status = 401),
        (status = 404, description = "Not linked by the caller, or Drive disabled"),
    )
)]
pub async fn set_sharing(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidJson(body): ValidJson<SharingBody>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        service::set_sharing(&ctx, &user.id, &file_id, body.sharing, &ip).await?,
    ))
}

/// Re-run the sync of the caller's link after an error.
#[utoipa::path(
    post,
    path = "/api/v1/files/{id}/drive/retry",
    operation_id = "retry_drive_sync",
    tag = "drive",
    params(("id" = String, Path, description = "File id")),
    responses(
        (status = 200, body = FileIdResult),
        (status = 400, description = "Google Drive not connected"),
        (status = 401),
        (status = 404, description = "Not linked by the caller, or Drive disabled"),
    )
)]
pub async fn retry(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
    Path(file_id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(service::retry(&ctx, &user.id, &file_id).await?))
}

/// Stop mirroring a file; `removeCopy=true` also deletes the Drive copy.
#[utoipa::path(
    delete,
    path = "/api/v1/files/{id}/drive/link",
    tag = "drive",
    params(("id" = String, Path, description = "File id"), UnlinkQuery),
    responses(
        (status = 200, body = FileIdResult),
        (status = 401),
        (status = 404, description = "Not linked by the caller, or Drive disabled"),
    )
)]
pub async fn unlink(
    CurrentUser(user): CurrentUser,
    State(AppState(ctx)): State<AppState>,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidQuery(query): ValidQuery<UnlinkQuery>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        service::unlink(&ctx, &user.id, &file_id, query.remove_copy, &ip).await?,
    ))
}
