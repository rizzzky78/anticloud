//! Tags and tag autocomplete (R6.4; ports of `actions/tags.ts` and
//! `app/api/tags/autocomplete/route.ts`).

use anticloud_core::access::AccessUser;
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::AuthUser;
use anticloud_core::tags;
use axum::extract::{Path, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::{IntoParams, ToSchema};
use validator::Validate;

use super::notifications::Success;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, CurrentUser, Guest, UnlockedFile, ValidJson, ValidQuery};

/// Tag routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/tags/autocomplete", get(autocomplete))
        .route("/api/v1/files/{id}/tags", post(add_tag))
        .route("/api/v1/files/{id}/tags/{tag}", delete(remove_tag))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(add_tag, remove_tag, autocomplete))]
pub(crate) struct ApiDoc;

/// The access identity of a signed-in caller.
pub(super) fn access_user(user: &AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: &user.id,
        role: user.role,
    }
}

/// `POST /api/v1/files/{id}/tags` body.
#[derive(Debug, Deserialize, Validate, ToSchema)]
pub struct AddTagBody {
    /// The tag; lowercased, letters, digits, `_` and `-` only (1–64 characters).
    #[validate(length(max = 256, message = "Input is too long"))]
    value: String,
}

/// Tag a file (collaborators only; not on read-only files). Idempotent.
#[utoipa::path(
    post,
    path = "/api/v1/files/{id}/tags",
    tag = "tags",
    params(("id" = String, Path, description = "File id")),
    request_body = AddTagBody,
    responses(
        (status = 200, body = Success),
        (status = 400, description = "Invalid tag"),
        (status = 403, description = "Not a collaborator"),
        (status = 404, description = "File not found"),
        (status = 423, description = "Read-only file"),
    )
)]
pub async fn add_tag(
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Guest>,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidJson(body): ValidJson<AddTagBody>,
) -> ApiResult<Json<Success>> {
    let value = tags::normalize_new_tag(&body.value)?;
    tags::add_tag(&db, &redis, access_user(&user), &file_id, &value, &ip).await?;
    Ok(Json(Success { success: true }))
}

/// Remove a tag from a file (collaborators only; not on read-only files). Idempotent.
#[utoipa::path(
    delete,
    path = "/api/v1/files/{id}/tags/{tag}",
    tag = "tags",
    params(("id" = String, Path, description = "File id"), ("tag" = String, Path, description = "Tag value")),
    responses((status = 200, body = Success), (status = 403), (status = 404), (status = 423))
)]
pub async fn remove_tag(
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Guest>,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ClientIp(ip): ClientIp,
    Path((file_id, tag)): Path<(String, String)>,
) -> ApiResult<Json<Success>> {
    let value = tags::normalize_tag_ref(&tag)?;
    tags::remove_tag(&db, &redis, access_user(&user), &file_id, &value, &ip).await?;
    Ok(Json(Success { success: true }))
}

fn default_limit() -> u8 {
    10
}

/// `GET /api/tags/autocomplete` query.
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct AutocompleteQuery {
    /// Tag prefix (trimmed, 1–64 characters, case-insensitive).
    #[validate(length(max = 256, message = "Input is too long"))]
    q: String,
    /// Suggestions to return (1–50, default 10).
    #[serde(default = "default_limit")]
    #[validate(range(min = 1, max = 50, message = "limit must be between 1 and 50"))]
    limit: u8,
}

/// Autocomplete response.
#[derive(Debug, Serialize, ToSchema)]
pub struct Suggestions {
    /// Matching tags, most used first.
    pub suggestions: Vec<String>,
}

/// Tags starting with `q` on files the caller can read, most used first.
#[utoipa::path(
    get,
    path = "/api/tags/autocomplete",
    tag = "tags",
    params(AutocompleteQuery),
    responses((status = 200, body = Suggestions), (status = 400), (status = 401))
)]
pub async fn autocomplete(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ValidQuery(query): ValidQuery<AutocompleteQuery>,
) -> ApiResult<Json<Suggestions>> {
    let prefix = tags::normalize_prefix(&query.q)?;
    let suggestions = tags::suggest_tags(&db, &redis, access_user(&user), &prefix, query.limit).await?;
    Ok(Json(Suggestions { suggestions }))
}
