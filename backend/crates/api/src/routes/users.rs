//! User directory search for sharing and mentions (R8.2; `actions/users.ts#searchUsers`).
//!
//! Any signed-in user may search; hits carry only id, name, username and avatar (phase 11.4
//! data minimisation), never an email address or role.

use anticloud_core::admin::{self, UserHit};
use axum::extract::State;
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
    Router::new().route("/api/v1/users/search", get(search_users))
}

/// OpenAPI fragment of this module, merged by `openapi.rs`.
#[allow(dead_code, reason = "read only by openapi.rs, which W4-C adds at merge")]
#[derive(utoipa::OpenApi)]
#[openapi(paths(search_users), components(schemas(UserHit)))]
pub(crate) struct ApiDoc;

/// `GET /api/v1/users/search` query (length rules are checked by `core::admin`).
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SearchQuery {
    /// Name, email or username fragment: at most 200 characters, under 2 (trimmed) finds nothing.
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
