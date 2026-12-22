//! User directory search for sharing and mentions (R8.2; `actions/users.ts#searchUsers`).
//!
//! Any signed-in user may search; hits carry only id, name, username and avatar (phase 11.4
//! data minimisation), never an email address or role.

use anticloud_core::admin::{self, UserHit};
use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use utoipa::IntoParams;
use validator::Validate;

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{CurrentUser, ValidQuery};

/// User search route.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/users/search", get(search_users))
        .route("/api/v1/users/{id}", get(user_by_id))
}

/// OpenAPI fragment of this module, merged by `openapi.rs`.
#[derive(utoipa::OpenApi)]
#[openapi(paths(search_users, user_by_id), components(schemas(UserHit)))]
pub(crate) struct ApiDoc;

/// `GET /api/v1/users/search` query (length rules are checked by `core::admin`).
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SearchQuery {
    /// Name, email or username fragment: at most 200 characters, under 2 (trimmed) finds nothing.
    #[validate(length(max = 1024, message = "Input is too long"))]
    q: Option<String>,
}

/// Up to 10 users matching `q` (`searchUsers`).
#[utoipa::path(get, path = "/api/v1/users/search", tag = "users", params(SearchQuery),
    responses((status = 200, body = Vec<UserHit>)))]
async fn search_users(
    State(state): State<AppState>,
    _user: CurrentUser,
    ValidQuery(query): ValidQuery<SearchQuery>,
) -> ApiResult<Json<Vec<UserHit>>> {
    Ok(Json(admin::search_users(&state.0, query.q.as_deref()).await?))
}

/// One user's id, name, username and avatar (the uploader badge of `/search`); `404` when unknown.
#[utoipa::path(get, path = "/api/v1/users/{id}", tag = "users", params(("id" = String, Path)),
    responses((status = 200, body = UserHit), (status = 404)))]
async fn user_by_id(
    State(state): State<AppState>,
    _user: CurrentUser,
    Path(id): Path<String>,
) -> ApiResult<Json<UserHit>> {
    Ok(Json(admin::user_hit(&state.0, &id).await?))
}
