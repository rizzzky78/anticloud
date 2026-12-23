//! Admin user lifecycle, system roles and quotas (R8.1, R8.2; `actions/admin-users.ts`,
//! `actions/roles.ts#setSystemRole`, `actions/users.ts#getUsers`/`setUserQuota`).
//!
//! Every route needs a system ADMIN or SUPERADMIN (`RequireRole<Admin>`: `401`, then `403`).
//! Superadmin-only rules, validation and the auth-bridge ordering live in `core::admin`.

use anticloud_core::admin::{self, AccountDeleted, AdminUserRow, AdminUsersPage, NewAccount, SystemRole};
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use secrecy::SecretString;
use serde::{Deserialize, Serialize};
use validator::Validate;

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{Admin, ClientIp, ListQuery, RequireRole, ValidJson, ValidQuery};

/// Admin user routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/admin/users", get(list_users).post(create_user))
        .route("/api/v1/admin/users/{id}", axum::routing::delete(delete_user))
        .route("/api/v1/admin/users/{id}/disabled", put(set_disabled))
        .route("/api/v1/admin/users/{id}/sign-out", post(sign_out))
        .route("/api/v1/admin/users/{id}/password", post(reset_password))
        .route("/api/v1/admin/users/{id}/role", put(set_role))
        .route("/api/v1/admin/users/{id}/quota", put(set_quota))
}

/// OpenAPI fragment of this module, merged by `openapi.rs`.
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        list_users,
        create_user,
        delete_user,
        set_disabled,
        sign_out,
        reset_password,
        set_role,
        set_quota
    ),
    components(schemas(
        CreateUserBody,
        DisabledBody,
        ResetPasswordBody,
        RoleBody,
        QuotaBody,
        UserRef,
        Disabled,
        Success,
        AccountDeleted,
        AdminUserRow,
        AdminUsersPage,
        SystemRole
    ))
)]
pub(crate) struct ApiDoc;

/// Body of `POST /api/v1/admin/users` (`createSchema`; validated by `core::admin`).
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
pub struct CreateUserBody {
    /// Display name, 1-100 characters after trimming.
    #[validate(length(max = 2048, message = "Input is too long"))]
    pub name: String,
    /// Email address, stored lower-cased.
    #[validate(length(max = 1024, message = "Input is too long"))]
    pub email: String,
    /// Optional username: 3-30 of `a-z 0-9 _ .`, lower-cased.
    #[validate(length(max = 256, message = "Input is too long"))]
    pub username: Option<String>,
    /// Initial password, 12-128 characters.
    #[validate(length(max = 1024, message = "Input is too long"))]
    pub password: String,
    /// System role, `VIEWER` when absent.
    pub role: Option<SystemRole>,
}

/// Body of `PUT /api/v1/admin/users/{id}/disabled`.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
pub struct DisabledBody {
    /// Disable (`true`) or re-enable.
    pub disabled: bool,
    /// Optional reason, at most 280 characters after trimming.
    #[validate(length(max = 1000, message = "Input is too long"))]
    pub reason: Option<String>,
}

/// Body of `POST /api/v1/admin/users/{id}/password`.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
pub struct ResetPasswordBody {
    /// New password, 12-128 characters.
    #[validate(length(max = 1024, message = "Input is too long"))]
    pub password: String,
}

/// Body of `PUT /api/v1/admin/users/{id}/role`.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RoleBody {
    /// The new system role.
    pub new_role: SystemRole,
}

/// Body of `PUT /api/v1/admin/users/{id}/quota`.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct QuotaBody {
    /// Whole MiB in `0..=100000000`; `0` = unlimited, `null` = deployment default.
    pub quota_mb: Option<f64>,
}

/// Query of `DELETE /api/v1/admin/users/{id}`.
#[derive(Debug, Deserialize, Validate, utoipa::IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct DeleteQuery {
    /// Hand files and folders to this user; absent leaves them unowned.
    #[validate(length(max = 256, message = "Input is too long"))]
    pub transfer_to_user_id: Option<String>,
}

/// `{ userId }`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserRef {
    /// The affected account.
    pub user_id: String,
}

/// `{ userId, disabled }`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Disabled {
    /// The affected account.
    pub user_id: String,
    /// The new state.
    pub disabled: bool,
}

/// `{ success: true }`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct Success {
    /// Always `true`.
    pub success: bool,
}

fn user_ref(user_id: String) -> Json<UserRef> {
    Json(UserRef { user_id })
}

/// One page of users with usage and quotas, newest first (`getUsers`). `q` matches name, email
/// and username.
#[utoipa::path(get, path = "/api/v1/admin/users", tag = "admin-users", params(ListQuery),
    responses((status = 200, body = AdminUsersPage)))]
async fn list_users(
    State(state): State<AppState>,
    _admin: RequireRole<Admin>,
    ValidQuery(query): ValidQuery<ListQuery>,
) -> ApiResult<Json<AdminUsersPage>> {
    let page = admin::list_users(
        &state.0,
        query.q.as_deref(),
        query.cursor.as_deref(),
        query.limit(),
    );
    Ok(Json(page.await?))
}

/// Create an account with an initial password (`createUserAccount`).
#[utoipa::path(post, path = "/api/v1/admin/users", tag = "admin-users", request_body = CreateUserBody,
    responses((status = 201, body = UserRef)))]
async fn create_user(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    ValidJson(body): ValidJson<CreateUserBody>,
) -> ApiResult<(StatusCode, Json<UserRef>)> {
    let input = NewAccount {
        name: body.name,
        email: body.email,
        username: body.username,
        password: SecretString::from(body.password),
        role: body.role,
    };
    let user_id = admin::create_account(&state.0, &actor.0, &ip, input).await?;
    Ok((StatusCode::CREATED, user_ref(user_id)))
}

/// Disable or re-enable an account (`setUserDisabled`).
#[utoipa::path(put, path = "/api/v1/admin/users/{id}/disabled", tag = "admin-users", request_body = DisabledBody,
    params(("id" = String, Path, description = "User id")),
    responses((status = 200, body = Disabled)))]
async fn set_disabled(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<DisabledBody>,
) -> ApiResult<Json<Disabled>> {
    let reason = body.reason.as_deref();
    admin::set_disabled(&state.0, &actor.0, &ip, &id, body.disabled, reason).await?;
    Ok(Json(Disabled {
        user_id: id,
        disabled: body.disabled,
    }))
}

/// Sign a user out of every device (`signOutUserEverywhere`).
#[utoipa::path(post, path = "/api/v1/admin/users/{id}/sign-out", tag = "admin-users",
    params(("id" = String, Path, description = "User id")),
    responses((status = 200, body = UserRef)))]
async fn sign_out(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<UserRef>> {
    admin::sign_out_everywhere(&state.0, &actor.0, &ip, &id).await?;
    Ok(user_ref(id))
}

/// Set a new password and sign the user out everywhere (`resetUserPassword`).
#[utoipa::path(post, path = "/api/v1/admin/users/{id}/password", tag = "admin-users", request_body = ResetPasswordBody,
    params(("id" = String, Path, description = "User id")),
    responses((status = 200, body = UserRef)))]
async fn reset_password(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<ResetPasswordBody>,
) -> ApiResult<Json<UserRef>> {
    let password = SecretString::from(body.password);
    admin::reset_password(&state.0, &actor.0, &ip, &id, &password).await?;
    Ok(user_ref(id))
}

/// Delete an account, optionally transferring its files and folders (`deleteUserAccount`).
#[utoipa::path(delete, path = "/api/v1/admin/users/{id}", tag = "admin-users",
    params(("id" = String, Path, description = "User id"), DeleteQuery),
    responses((status = 200, body = AccountDeleted)))]
async fn delete_user(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidQuery(query): ValidQuery<DeleteQuery>,
) -> ApiResult<Json<AccountDeleted>> {
    let transfer_to = query.transfer_to_user_id.as_deref();
    Ok(Json(
        admin::delete_account(&state.0, &actor.0, &ip, &id, transfer_to).await?,
    ))
}

/// Change a user's system role (`setSystemRole`).
#[utoipa::path(put, path = "/api/v1/admin/users/{id}/role", tag = "admin-users", request_body = RoleBody,
    params(("id" = String, Path, description = "User id")),
    responses((status = 200, body = Success)))]
async fn set_role(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<RoleBody>,
) -> ApiResult<Json<Success>> {
    admin::set_system_role(&state.0, &actor.0, &ip, &id, body.new_role).await?;
    Ok(Json(Success { success: true }))
}

/// Set a user's storage quota (`setUserQuota`).
#[utoipa::path(put, path = "/api/v1/admin/users/{id}/quota", tag = "admin-users", request_body = QuotaBody,
    params(("id" = String, Path, description = "User id")),
    responses((status = 200, body = UserRef)))]
async fn set_quota(
    State(state): State<AppState>,
    actor: RequireRole<Admin>,
    ClientIp(ip): ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<QuotaBody>,
) -> ApiResult<Json<UserRef>> {
    admin::set_user_quota(&state.0, &actor.0, &ip, &id, body.quota_mb).await?;
    Ok(user_ref(id))
}
