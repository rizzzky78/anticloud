//! File search (R6.6; port of `actions/search.ts` with the `/search` URL filters of
//! `lib/search.ts#parseSearchFilters`).

use std::sync::Arc;

use anticloud_core::config::Config;
use anticloud_core::error::AppResult;
use anticloud_core::redis::RedisHandle;
use anticloud_core::scan::ScanPolicy;
use anticloud_core::search::{self, RawSearchFilters, SearchPage};
use anticloud_core::session::AuthUser;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::PgPool;
use utoipa::IntoParams;
use validator::Validate;

use super::tags::access_user;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{CurrentUser, ValidQuery, lift_unlocked};

/// Search routes.
pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/search", get(search_files))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(search_files))]
pub(crate) struct ApiDoc;

/// `GET /api/v1/search` query.
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct SearchQuery {
    /// Free text: words match name, tags, mentioned usernames and the note (prefix match);
    /// the whole text also matches as a name substring.
    #[serde(default)]
    #[validate(length(max = 256, message = "Search text is too long"))]
    q: String,
    /// Comma-separated tags that must all be on the file.
    #[validate(length(max = 2048, message = "Input is too long"))]
    tags: Option<String>,
    /// Owner id.
    #[validate(length(max = 256, message = "Input is too long"))]
    uploader_id: Option<String>,
    /// Exact MIME type (`all` for any).
    #[validate(length(max = 256, message = "Input is too long"))]
    mime_type: Option<String>,
    /// Created at or after (ISO-8601 or `YYYY-MM-DD`).
    #[validate(length(max = 64, message = "Input is too long"))]
    start: Option<String>,
    /// Created at or before (ISO-8601, or `YYYY-MM-DD` for that whole day).
    #[validate(length(max = 64, message = "Input is too long"))]
    end: Option<String>,
    /// `nextCursor` of the previous page.
    #[validate(length(max = 2048, message = "Invalid cursor"))]
    cursor: Option<String>,
}

/// Search the files the caller can read, 50 per page.
#[utoipa::path(
    get,
    path = "/api/v1/search",
    tag = "search",
    params(SearchQuery),
    responses((status = 200, body = SearchPage), (status = 400), (status = 401))
)]
pub async fn search_files(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    ValidQuery(query): ValidQuery<SearchQuery>,
) -> ApiResult<Json<SearchPage>> {
    Ok(Json(
        search_page(&db, &redis, &config, &user, &headers, &query).await?,
    ))
}

/// One result page for `query`, shared with `GET /api/files?view=search`.
pub(super) async fn search_page(
    db: &PgPool,
    redis: &RedisHandle,
    config: &Config,
    user: &AuthUser,
    headers: &HeaderMap,
    query: &SearchQuery,
) -> AppResult<SearchPage> {
    let filters = search::parse_search_filters(RawSearchFilters {
        tags: query.tags.as_deref(),
        uploader_id: query.uploader_id.as_deref(),
        mime_type: query.mime_type.as_deref(),
        start: query.start.as_deref(),
        end: query.end.as_deref(),
    });
    let mut page = search::search_files(
        db,
        redis,
        ScanPolicy::from(config),
        access_user(user),
        &query.q,
        &filters,
        query.cursor.as_deref(),
    )
    .await?;
    /* After the shared result cache: an unlock belongs to this browser only. */
    let locks = page.results.iter_mut().map(|r| (r.id.as_str(), &mut r.locked));
    lift_unlocked(db, config, headers, locks).await?;
    Ok(page)
}
