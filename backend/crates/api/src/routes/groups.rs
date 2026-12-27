//! Groups, members, managers and group file grants (R7.2; `actions/groups.ts`).
//!
//! Every route needs a session (`CurrentUser`, `401` first, as `requireSession`). Group-level
//! rules (system admin, group manager, self-leave) live in `core::groups`; the file routes
//! gate on the file (`UnlockedFile<Viewer>` to list, `FileAccess<Admin>` to grant or revoke).

use anticloud_core::groups::{
    self, FileGroupGrant, GroupDetail, GroupGrantInput, GroupRef, GroupsPage, ShareRole,
};
use anticloud_core::redis::RedisHandle;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use validator::{Validate, ValidationError};

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{
    Admin, ClientIp, CurrentUser, FileAccess, ListQuery, UnlockedFile, ValidJson, ValidQuery, Viewer,
};

/// Group routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/groups", get(list_groups).post(create_group))
        .route(
            "/api/v1/groups/{id}",
            get(get_group).patch(update_group).delete(delete_group),
        )
        .route("/api/v1/groups/{id}/members", post(add_member))
        .route("/api/v1/groups/{id}/members/{userId}", delete(remove_member))
        .route("/api/v1/groups/{id}/members/{userId}/manager", put(set_manager))
        .route(
            "/api/v1/files/{id}/group-permissions",
            get(list_file_grants).post(grant_file_role),
        )
        .route(
            "/api/v1/files/{id}/group-permissions/{groupId}",
            delete(revoke_file_role),
        )
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(
    list_groups,
    create_group,
    get_group,
    update_group,
    delete_group,
    add_member,
    remove_member,
    set_manager,
    list_file_grants,
    grant_file_role,
    revoke_file_role
))]
pub(crate) struct ApiDoc;

/// Turn a core input rule into a `validator` error carrying the same message.
fn rule(result: anticloud_core::error::AppResult<impl Sized>) -> Result<(), ValidationError> {
    result
        .map(|_| ())
        .map_err(|err| ValidationError::new("invalid").with_message(err.message().to_owned().into()))
}

fn valid_name(name: &str) -> Result<(), ValidationError> {
    rule(groups::group_name(name))
}

fn valid_description(description: &str) -> Result<(), ValidationError> {
    rule(groups::group_description(Some(description)))
}

fn valid_expiry(expires_at: &str) -> Result<(), ValidationError> {
    rule(groups::parse_expiry(Some(expires_at)))
}

/// Body of `POST /api/v1/groups` and `PATCH /api/v1/groups/{id}` (`createGroupSchema`).
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupBody {
    /// 2-64 characters after trimming.
    #[validate(custom(function = "valid_name"))]
    pub name: String,
    /// At most 280 characters; blank or absent clears it.
    #[validate(custom(function = "valid_description"))]
    pub description: Option<String>,
}

/// Body of `POST /api/v1/groups/{id}/members`.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct MemberBody {
    /// The user to add.
    #[validate(length(min = 1, message = "Too small: expected string to have >=1 characters"))]
    pub user_id: String,
}

/// Body of `PUT /api/v1/groups/{id}/members/{userId}/manager`.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagerBody {
    /// Promote (`true`) or demote.
    pub is_manager: bool,
}

/// Body of `POST /api/v1/files/{id}/group-permissions` (`grantGroupSchema`).
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupGrantBody {
    /// Grantee group.
    #[validate(length(min = 1, message = "Too small: expected string to have >=1 characters"))]
    pub group_id: String,
    /// `VIEWER`, `EDITOR` or `ADMIN`.
    pub role: ShareRole,
    /// Optional ISO-8601 expiry in the future; `null` or absent = permanent.
    #[validate(custom(function = "valid_expiry"))]
    pub expires_at: Option<String>,
}

/// `{ success: true }`, the result of the file grant mutations.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct Success {
    /// Always `true`.
    pub success: bool,
}

const SUCCESS: Success = Success { success: true };

/// One page of groups with the caller's membership, alphabetical (`listGroups`). `q` matches the
/// name.
#[utoipa::path(get, path = "/api/v1/groups", tag = "groups", params(ListQuery),
    responses((status = 200, body = GroupsPage)))]
async fn list_groups(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
    ValidQuery(query): ValidQuery<ListQuery>,
) -> ApiResult<Json<GroupsPage>> {
    let page = groups::list_groups(
        &db,
        &user.id,
        query.q.as_deref(),
        query.cursor.as_deref(),
        query.limit(),
    );
    Ok(Json(page.await?))
}

/// Create a group (`createGroup`, system admins).
#[utoipa::path(post, path = "/api/v1/groups", tag = "groups", request_body = GroupBody,
    responses((status = 201, body = GroupRef)))]
async fn create_group(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    ValidJson(body): ValidJson<GroupBody>,
) -> ApiResult<(StatusCode, Json<GroupRef>)> {
    let group = groups::create_group(&db, &user, &ip, &body.name, body.description.as_deref()).await?;
    Ok((StatusCode::CREATED, Json(group)))
}

/// One group with its members (`getGroup`).
#[utoipa::path(get, path = "/api/v1/groups/{id}", tag = "groups",
    params(("id" = String, Path, description = "Group id")),
    responses((status = 200, body = GroupDetail)))]
async fn get_group(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
) -> ApiResult<Json<GroupDetail>> {
    Ok(Json(groups::get_group(&db, &user, &id).await?))
}

/// Rename or re-describe a group (`updateGroup`, admins and managers).
#[utoipa::path(patch, path = "/api/v1/groups/{id}", tag = "groups", request_body = GroupBody,
    params(("id" = String, Path, description = "Group id")),
    responses((status = 200, body = GroupRef)))]
async fn update_group(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<GroupBody>,
) -> ApiResult<Json<GroupRef>> {
    let description = body.description.as_deref();
    Ok(Json(
        groups::update_group(&db, &user, &ip, &id, &body.name, description).await?,
    ))
}

/// Delete a group (`deleteGroup`, system admins).
#[utoipa::path(delete, path = "/api/v1/groups/{id}", tag = "groups",
    params(("id" = String, Path, description = "Group id")),
    responses((status = 200, body = GroupRef)))]
async fn delete_group(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<GroupRef>> {
    Ok(Json(groups::delete_group(&db, &redis, &user, &ip, &id).await?))
}

/// Add a member (`addGroupMember`, admins and managers).
#[utoipa::path(post, path = "/api/v1/groups/{id}/members", tag = "groups", request_body = MemberBody,
    params(("id" = String, Path, description = "Group id")),
    responses((status = 200, body = GroupRef)))]
async fn add_member(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<MemberBody>,
) -> ApiResult<Json<GroupRef>> {
    let group = groups::add_group_member(&db, &redis, &user, &ip, &id, &body.user_id).await?;
    Ok(Json(group))
}

/// Remove a member, or leave when `userId` is the caller (`removeGroupMember`).
#[utoipa::path(delete, path = "/api/v1/groups/{id}/members/{userId}", tag = "groups",
    params(("id" = String, Path, description = "Group id"), ("userId" = String, Path, description = "Member")),
    responses((status = 200, body = GroupRef)))]
async fn remove_member(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path((id, user_id)): Path<(String, String)>,
) -> ApiResult<Json<GroupRef>> {
    let group = groups::remove_group_member(&db, &redis, &user, &ip, &id, &user_id).await?;
    Ok(Json(group))
}

/// Promote or demote a member (`setGroupManager`, admins and managers).
#[utoipa::path(put, path = "/api/v1/groups/{id}/members/{userId}/manager", tag = "groups",
    request_body = ManagerBody,
    params(("id" = String, Path, description = "Group id"), ("userId" = String, Path, description = "Member")),
    responses((status = 200, body = GroupRef)))]
async fn set_manager(
    State(db): State<PgPool>,
    CurrentUser(user): CurrentUser,
    ClientIp(ip): ClientIp,
    Path((id, user_id)): Path<(String, String)>,
    ValidJson(body): ValidJson<ManagerBody>,
) -> ApiResult<Json<GroupRef>> {
    let group = groups::set_group_manager(&db, &user, &ip, &id, &user_id, body.is_manager).await?;
    Ok(Json(group))
}

/// Live group shares of a file (`getFileGroupPermissions`, file viewers).
#[utoipa::path(get, path = "/api/v1/files/{id}/group-permissions", tag = "groups",
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = Vec<FileGroupGrant>)))]
async fn list_file_grants(
    State(db): State<PgPool>,
    CurrentUser(_user): CurrentUser,
    UnlockedFile(access): UnlockedFile<Viewer>,
) -> ApiResult<Json<Vec<FileGroupGrant>>> {
    Ok(Json(groups::file_group_grants(&db, &access.file_id).await?))
}

/// Share a file with a group or change its level (`grantGroupRole`, file managers).
#[utoipa::path(post, path = "/api/v1/files/{id}/group-permissions", operation_id = "grant_file_group_role", tag = "groups",
    request_body = GroupGrantBody,
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = Success)))]
async fn grant_file_role(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    access: FileAccess<Admin>,
    ClientIp(ip): ClientIp,
    ValidJson(body): ValidJson<GroupGrantBody>,
) -> ApiResult<Json<Success>> {
    let input = GroupGrantInput {
        group_id: &body.group_id,
        role: body.role,
        expires_at: body.expires_at.as_deref(),
    };
    groups::grant_group_role(&db, &redis, &user, &ip, &access.file_id, input).await?;
    Ok(Json(SUCCESS))
}

/// Stop sharing a file with a group (`revokeGroupRole`, file managers).
#[utoipa::path(delete, path = "/api/v1/files/{id}/group-permissions/{groupId}", operation_id = "revoke_file_group_role", tag = "groups",
    params(("id" = String, Path, description = "File id"), ("groupId" = String, Path, description = "Group id")),
    responses((status = 200, body = Success)))]
async fn revoke_file_role(
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    CurrentUser(user): CurrentUser,
    access: FileAccess<Admin>,
    ClientIp(ip): ClientIp,
    Path((_file_id, group_id)): Path<(String, String)>,
) -> ApiResult<Json<Success>> {
    groups::revoke_group_role(&db, &redis, &user, &ip, &access.file_id, &group_id).await?;
    Ok(Json(SUCCESS))
}
