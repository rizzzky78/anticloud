//! User file grants, folder shares and the shared views (R7.1, R7.3).
//!
//! Ports `grantFileRole`, `revokeFileRole`, `getFilePermissions`, `leaveShare` (`actions/roles.ts`),
//! `listFolderShares`, `shareFolder`, `revokeFolderShare` (`actions/folders.ts`) and
//! `lib/shares.ts`. Folders are addressed by path (query or body), not by a `{id}` segment,
//! because a legacy folder has no row (and so no id) until its first share; folder shares are
//! revoked by share id, which covers user and group shares alike. Every access decision lives
//! in the `core::shares` service.

use anticloud_core::redis::RedisHandle;
use anticloud_core::shares::{
    self, FilePermissionEntry, FolderShareInput, FolderShareItem, ShareRequest, ShareRole, ShareTarget,
    SharedByMeEntry, SharedFolderEntry, SharedWithMeEntry,
};
use axum::extract::{Path, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use validator::Validate;

use super::tags::access_user;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, CurrentUser, UnlockedFile, ValidJson, ValidQuery, Viewer};

/// Sharing routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/files/{id}/permissions",
            get(file_permissions).post(grant_file_role),
        )
        .route(
            "/api/v1/files/{id}/permissions/{userId}",
            delete(revoke_file_role),
        )
        .route("/api/v1/files/{id}/leave", post(leave_share))
        .route("/api/v1/shares/with-me", get(shared_with_me))
        .route("/api/v1/shares/by-me", get(shared_by_me))
        .route("/api/v1/shares/folders-with-me", get(folders_shared_with_me))
        .route(
            "/api/v1/folders/shares",
            get(list_folder_shares).post(share_folder),
        )
        .route("/api/v1/folders/shares/{shareId}", delete(revoke_folder_share))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(
    file_permissions,
    grant_file_role,
    revoke_file_role,
    leave_share,
    shared_with_me,
    shared_by_me,
    folders_shared_with_me,
    list_folder_shares,
    share_folder,
    revoke_folder_share
))]
pub(crate) struct ApiDoc;

/// `{ "success": true }`, the result of every mutating sharing action.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, utoipa::ToSchema)]
pub struct Success {
    /// Always `true`; failures are `{ code, message }` errors.
    pub success: bool,
}

const SUCCESS: Json<Success> = Json(Success { success: true });

/// `grantFileRole` input (the file comes from the path).
#[derive(Debug, Clone, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GrantFileRoleBody {
    /// The grantee.
    #[validate(length(max = 256, message = "Input is too long"))]
    pub target_user_id: String,
    /// Tier to grant.
    pub role: ShareRole,
    /// ISO 8601 expiry in the future; absent or `null` for a permanent grant.
    #[serde(default)]
    #[validate(length(max = 64, message = "Input is too long"))]
    pub expires_at: Option<String>,
}

/// `shareFolder` input.
#[derive(Debug, Clone, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareFolderBody {
    /// Folder path (normalised by the service).
    #[validate(length(max = 4096, message = "Input is too long"))]
    pub path: String,
    /// User or group.
    pub target_type: ShareTarget,
    /// The user or group id.
    #[validate(length(min = 1, message = "Too small: expected string to have >=1 characters"))]
    pub target_id: String,
    /// Tier to grant.
    pub role: ShareRole,
    /// ISO 8601 expiry in the future; absent or `null` for a permanent share.
    #[serde(default)]
    #[validate(length(max = 64, message = "Input is too long"))]
    pub expires_at: Option<String>,
}

/// `listFolderShares` query.
#[derive(Debug, Clone, Deserialize, Validate, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct FolderPathQuery {
    /// Folder path (normalised by the service).
    #[validate(length(max = 4096, message = "Input is too long"))]
    pub path: String,
}

/// Live grants on a file (`getFilePermissions`; needs VIEWER on the file).
#[utoipa::path(get, path = "/api/v1/files/{id}/permissions", tag = "shares",
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = [FilePermissionEntry])))]
async fn file_permissions(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Viewer>,
    Path(file_id): Path<String>,
) -> ApiResult<Json<Vec<FilePermissionEntry>>> {
    Ok(Json(
        shares::file_permissions(&db, &redis, &user, &file_id).await?,
    ))
}

/// Grant or change a user's tier on a file (`grantFileRole`; needs ADMIN on the file).
#[utoipa::path(post, path = "/api/v1/files/{id}/permissions", tag = "shares",
    params(("id" = String, Path, description = "File id")),
    request_body = GrantFileRoleBody, responses((status = 200, body = Success)))]
async fn grant_file_role(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidJson(body): ValidJson<GrantFileRoleBody>,
) -> ApiResult<Json<Success>> {
    let share = ShareRequest {
        role: body.role,
        expires_at: body.expires_at.as_deref(),
    };
    shares::grant_file_role(&db, &redis, &user, &ip, &file_id, &body.target_user_id, share).await?;
    Ok(SUCCESS)
}

/// Remove a user's grant on a file (`revokeFileRole`; needs ADMIN on the file).
#[utoipa::path(delete, path = "/api/v1/files/{id}/permissions/{userId}", tag = "shares",
    params(("id" = String, Path, description = "File id"), ("userId" = String, Path, description = "Grantee")),
    responses((status = 200, body = Success)))]
async fn revoke_file_role(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path((file_id, target_user_id)): Path<(String, String)>,
) -> ApiResult<Json<Success>> {
    shares::revoke_file_role(&db, &redis, &user, &ip, &file_id, &target_user_id).await?;
    Ok(SUCCESS)
}

/// Drop the caller's own grant on a file (`leaveShare`).
#[utoipa::path(post, path = "/api/v1/files/{id}/leave", tag = "shares",
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = Success)))]
async fn leave_share(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
) -> ApiResult<Json<Success>> {
    shares::leave_share(&db, &redis, &user, &ip, &file_id).await?;
    Ok(SUCCESS)
}

/// Files shared with the caller (`listSharedWithMe`).
#[utoipa::path(get, path = "/api/v1/shares/with-me", tag = "shares",
    responses((status = 200, body = [SharedWithMeEntry])))]
async fn shared_with_me(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
) -> ApiResult<Json<Vec<SharedWithMeEntry>>> {
    Ok(Json(shares::list_shared_with_me(&db, access_user(&user)).await?))
}

/// Files the caller shares out (`listSharedByMe`).
#[utoipa::path(get, path = "/api/v1/shares/by-me", tag = "shares",
    responses((status = 200, body = [SharedByMeEntry])))]
async fn shared_by_me(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
) -> ApiResult<Json<Vec<SharedByMeEntry>>> {
    Ok(Json(shares::list_shared_by_me(&db, &user.id).await?))
}

/// Folders shared with the caller (`listFoldersSharedWithMe`).
#[utoipa::path(get, path = "/api/v1/shares/folders-with-me", tag = "shares",
    responses((status = 200, body = [SharedFolderEntry])))]
async fn folders_shared_with_me(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
) -> ApiResult<Json<Vec<SharedFolderEntry>>> {
    Ok(Json(
        shares::list_folders_shared_with_me(&db, access_user(&user)).await?,
    ))
}

/// Shares on a folder (`listFolderShares`; needs manage rights on the folder).
#[utoipa::path(get, path = "/api/v1/folders/shares", tag = "shares", params(FolderPathQuery),
    responses((status = 200, body = [FolderShareItem])))]
async fn list_folder_shares(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
    ValidQuery(query): ValidQuery<FolderPathQuery>,
) -> ApiResult<Json<Vec<FolderShareItem>>> {
    Ok(Json(shares::list_folder_shares(&db, &user, &query.path).await?))
}

/// Share a folder with a user or group (`shareFolder`; needs manage rights on the folder).
#[utoipa::path(post, path = "/api/v1/folders/shares", tag = "shares",
    request_body = ShareFolderBody, responses((status = 200, body = Success)))]
async fn share_folder(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    ValidJson(body): ValidJson<ShareFolderBody>,
) -> ApiResult<Json<Success>> {
    let input = FolderShareInput {
        path: &body.path,
        target_type: body.target_type,
        target_id: &body.target_id,
        share: ShareRequest {
            role: body.role,
            expires_at: body.expires_at.as_deref(),
        },
    };
    shares::share_folder(&db, &redis, &user, &ip, input).await?;
    Ok(SUCCESS)
}

/// Remove one folder share (`revokeFolderShare`; needs manage rights on the folder).
#[utoipa::path(delete, path = "/api/v1/folders/shares/{shareId}", tag = "shares",
    params(("shareId" = String, Path, description = "Folder share id")),
    responses((status = 200, body = Success)))]
async fn revoke_folder_share(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(share_id): Path<String>,
) -> ApiResult<Json<Success>> {
    shares::revoke_folder_share(&db, &redis, &user, &ip, &share_id).await?;
    Ok(SUCCESS)
}
