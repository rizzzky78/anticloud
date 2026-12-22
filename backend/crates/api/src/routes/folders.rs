//! Folder tree queries and operations (R5.3; replaces the folder parts of
//! `lib/file-list.ts` and the server actions of `actions/folders.ts`). Folders are addressed
//! by path, not id: a legacy folder (derived only from file paths) has no row and no id.

use anticloud_core::access::FolderAccess;
use anticloud_core::files::list::{immediate_subfolders, list_user_folder_paths};
use anticloud_core::folders::{
    self, DedicationInput, FolderDeleted, PathResult, Success, UploadConflict, UploadEntry, UploadTargetCheck,
};
use anticloud_core::paths::folder_path_param;
use axum::extract::State;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use utoipa::IntoParams;
use validator::Validate;

use super::files::{access_user, actor};
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, CurrentUser, MaybeUser, ValidJson, ValidQuery};

/// Folder routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/folders", post(create).delete(delete))
        .route("/api/v1/folders/children", get(children))
        .route("/api/v1/folders/paths", get(paths))
        .route("/api/v1/folders/info", get(info))
        .route("/api/v1/folders/targets", get(targets))
        .route("/api/v1/folders/check-upload", post(check_upload))
        .route("/api/v1/folders/conflicts", post(conflicts))
        .route("/api/v1/folders/config", put(configure))
        .route("/api/v1/folders/rename", post(rename))
        .route("/api/v1/folders/move", post(move_folder))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(
    children,
    paths,
    info,
    targets,
    check_upload,
    conflicts,
    create,
    configure,
    rename,
    move_folder,
    delete
))]
pub(crate) struct ApiDoc;

/// `?path=` of folder queries.
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[into_params(parameter_in = Query)]
struct PathQuery {
    /// Folder path (`/` = root, normalised by the service).
    #[validate(length(max = 2048))]
    path: String,
}

/// Direct child folders of `path` the caller can see.
#[utoipa::path(get, path = "/api/v1/folders/children", tag = "folders", security((), ("session_cookie" = [])),
    params(PathQuery), responses((status = 200, body = Vec<String>)))]
async fn children(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    ValidQuery(q): ValidQuery<PathQuery>,
) -> ApiResult<Json<Vec<String>>> {
    let path = folder_path_param(&q.path)?;
    let all = list_user_folder_paths(&state.0.db, &state.0.redis, user.as_ref().map(access_user)).await?;
    Ok(Json(immediate_subfolders(&path, &all)))
}

/// Every folder path the caller can see (from visible files and folder rows).
#[utoipa::path(get, path = "/api/v1/folders/paths", tag = "folders", responses((status = 200, body = Vec<String>)))]
async fn paths(State(state): State<AppState>, MaybeUser(user): MaybeUser) -> ApiResult<Json<Vec<String>>> {
    let ctx = &state.0;
    Ok(Json(
        list_user_folder_paths(&ctx.db, &ctx.redis, user.as_ref().map(access_user)).await?,
    ))
}

/// What the caller may do with a folder (`getFolderInfo`).
#[utoipa::path(get, path = "/api/v1/folders/info", tag = "folders", params(PathQuery), responses((status = 200, body = FolderAccess)))]
async fn info(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ValidQuery(q): ValidQuery<PathQuery>,
) -> ApiResult<Json<FolderAccess>> {
    Ok(Json(
        folders::folder_info(&state.0.db, access_user(&user), &q.path).await?,
    ))
}

/// Upload destination choices (`listFolderTargets`).
#[utoipa::path(get, path = "/api/v1/folders/targets", tag = "folders", responses((status = 200, body = Vec<String>)))]
async fn targets(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
) -> ApiResult<Json<Vec<String>>> {
    let ctx = &state.0;
    Ok(Json(
        folders::folder_targets(&ctx.db, &ctx.redis, access_user(&user)).await?,
    ))
}

/// Upload target body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct CheckUploadBody {
    #[validate(length(max = 4096, message = "Input is too long"))]
    path: String,
    #[validate(length(max = 2048, message = "Input is too long"))]
    new_name: Option<String>,
}

/// Validate an upload destination (`checkUploadTarget`).
#[utoipa::path(post, path = "/api/v1/folders/check-upload", tag = "folders", request_body = CheckUploadBody,
    responses((status = 200, body = UploadTargetCheck)))]
async fn check_upload(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ValidJson(body): ValidJson<CheckUploadBody>,
) -> ApiResult<Json<UploadTargetCheck>> {
    let user = access_user(&user);
    Ok(Json(
        folders::check_upload_target(&state.0.db, user, &body.path, body.new_name.as_deref()).await?,
    ))
}

/// Conflict check body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
struct ConflictsBody {
    entries: Vec<UploadEntry>,
}

/// Which planned uploads clash with visible same-named files (`findUploadConflicts`).
#[utoipa::path(post, path = "/api/v1/folders/conflicts", tag = "folders", request_body = ConflictsBody,
    responses((status = 200, body = Vec<UploadConflict>)))]
async fn conflicts(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ValidJson(body): ValidJson<ConflictsBody>,
) -> ApiResult<Json<Vec<UploadConflict>>> {
    let ctx = &state.0;
    Ok(Json(
        folders::find_upload_conflicts(&ctx.db, &ctx.redis, access_user(&user), &body.entries).await?,
    ))
}

/// Create body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct CreateFolderBody {
    #[validate(length(max = 4096, message = "Input is too long"))]
    parent_path: String,
    #[validate(length(max = 2048, message = "Input is too long"))]
    name: String,
    dedication: Option<DedicationInput>,
}

/// Create a folder (`createFolder`).
#[utoipa::path(post, path = "/api/v1/folders", tag = "folders", request_body = CreateFolderBody,
    responses((status = 200, body = PathResult)))]
async fn create(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    ValidJson(body): ValidJson<CreateFolderBody>,
) -> ApiResult<Json<PathResult>> {
    let actor = actor(&user, &ip);
    let dedication = body.dedication.as_ref();
    Ok(Json(
        folders::create_folder(&state.0, &actor, &body.parent_path, &body.name, dedication).await?,
    ))
}

/// Configure body: the path plus the dedication settings.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
struct ConfigureBody {
    #[validate(length(max = 4096, message = "Input is too long"))]
    path: String,
    #[serde(flatten)]
    #[validate(skip)]
    settings: DedicationInput,
}

/// Change a folder's dedication and isolation (`configureFolder`).
#[utoipa::path(put, path = "/api/v1/folders/config", tag = "folders", request_body = ConfigureBody,
    responses((status = 200, body = Success)))]
async fn configure(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    ValidJson(body): ValidJson<ConfigureBody>,
) -> ApiResult<Json<Success>> {
    Ok(Json(
        folders::configure_folder(&state.0, &actor(&user, &ip), &body.path, &body.settings).await?,
    ))
}

/// Rename body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[schema(as = FolderRenameBody)]
struct RenameBody {
    #[validate(length(max = 4096, message = "Input is too long"))]
    path: String,
    #[validate(length(max = 2048, message = "Input is too long"))]
    name: String,
}

/// Rename a folder (`renameFolder`).
#[utoipa::path(post, path = "/api/v1/folders/rename", operation_id = "rename_folder", tag = "folders", request_body = RenameBody,
    responses((status = 200, body = PathResult)))]
async fn rename(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    ValidJson(body): ValidJson<RenameBody>,
) -> ApiResult<Json<PathResult>> {
    Ok(Json(
        folders::rename_folder(&state.0, &actor(&user, &ip), &body.path, &body.name).await?,
    ))
}

/// Move body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = FolderMoveBody)]
struct MoveBody {
    #[validate(length(max = 4096, message = "Input is too long"))]
    path: String,
    #[validate(length(max = 4096, message = "Input is too long"))]
    new_parent_path: String,
}

/// Move a folder under another parent (`moveFolder`).
#[utoipa::path(post, path = "/api/v1/folders/move", tag = "folders", request_body = MoveBody,
    responses((status = 200, body = PathResult)))]
async fn move_folder(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    ValidJson(body): ValidJson<MoveBody>,
) -> ApiResult<Json<PathResult>> {
    Ok(Json(
        folders::move_folder(&state.0, &actor(&user, &ip), &body.path, &body.new_parent_path).await?,
    ))
}

/// Delete a folder; its live files go to the recycle bin (`deleteFolder`).
#[utoipa::path(delete, path = "/api/v1/folders", tag = "folders", params(PathQuery), responses((status = 200, body = FolderDeleted)))]
async fn delete(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    ValidQuery(q): ValidQuery<PathQuery>,
) -> ApiResult<Json<FolderDeleted>> {
    Ok(Json(
        folders::delete_folder(&state.0, &actor(&user, &ip), &q.path).await?,
    ))
}
