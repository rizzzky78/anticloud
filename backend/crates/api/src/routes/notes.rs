//! File notes (R6.5; port of `actions/notes.ts`).

use anticloud_core::mentions::Actor;
use anticloud_core::notes::{self, NoteSnapshot};
use anticloud_core::redis::RedisHandle;
use axum::extract::{Path, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::PgPool;
use utoipa::{IntoParams, ToSchema};
use validator::Validate;

use super::tags::access_user;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{Admin, ClientIp, CurrentUser, FileAccess, Guest, UnlockedFile, ValidJson, ValidQuery};

/// Note routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/files/{id}/note", get(current_note).put(save_note))
        .route("/api/v1/files/{id}/note/history", get(note_history))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(current_note, save_note, note_history))]
pub(crate) struct ApiDoc;

/// The current note of a file, `null` before the first save (any access level).
#[utoipa::path(
    get,
    path = "/api/v1/files/{id}/note",
    tag = "notes",
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = Option<NoteSnapshot>), (status = 403), (status = 404))
)]
pub async fn current_note(
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Guest>,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    Path(file_id): Path<String>,
) -> ApiResult<Json<Option<NoteSnapshot>>> {
    Ok(Json(
        notes::current_note(&db, &redis, access_user(&user), &file_id).await?,
    ))
}

/// `PUT /api/v1/files/{id}/note` body.
#[derive(Debug, Deserialize, Validate, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SaveNoteBody {
    /// New note body (at most 100 000 characters; empty clears the note).
    #[validate(length(max = 200_000, message = "Input is too long"))]
    body: String,
    /// Version the editor started from (0 for a new note). When set, a save against a newer
    /// note is refused with `409 CONFLICT`; omitted, the save always appends.
    #[validate(range(min = 0, message = "baseVersion must not be negative"))]
    base_version: Option<i32>,
}

/// Save a new note version (collaborators only, not on read-only files). Two concurrent saves
/// from the same base: one succeeds, the other gets `409 CONFLICT`.
#[utoipa::path(
    put,
    path = "/api/v1/files/{id}/note",
    tag = "notes",
    params(("id" = String, Path, description = "File id")),
    request_body = SaveNoteBody,
    responses(
        (status = 200, body = NoteSnapshot),
        (status = 403), (status = 404), (status = 409), (status = 423),
    )
)]
pub async fn save_note(
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Guest>,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidJson(body): ValidJson<SaveNoteBody>,
) -> ApiResult<Json<NoteSnapshot>> {
    notes::validate_body(&body.body)?;
    let actor = Actor {
        id: &user.id,
        role: user.role,
        name: &user.name,
    };
    Ok(Json(
        notes::save_note(&db, &redis, actor, &file_id, &body.body, body.base_version, &ip).await?,
    ))
}

fn default_limit() -> u8 {
    20
}

/// `GET /api/v1/files/{id}/note/history` query.
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct HistoryQuery {
    /// Versions to return (1–100, default 20).
    #[serde(default = "default_limit")]
    #[validate(range(min = 1, max = 100, message = "limit must be between 1 and 100"))]
    limit: u8,
}

/// Note versions, newest first (ADMIN level on the file: history holds authorship data).
#[utoipa::path(
    get,
    path = "/api/v1/files/{id}/note/history",
    tag = "notes",
    params(("id" = String, Path, description = "File id"), HistoryQuery),
    responses((status = 200, body = Vec<NoteSnapshot>), (status = 403), (status = 404))
)]
pub async fn note_history(
    CurrentUser(_user): CurrentUser,
    access: FileAccess<Admin>,
    State(db): State<PgPool>,
    ValidQuery(query): ValidQuery<HistoryQuery>,
) -> ApiResult<Json<Vec<NoteSnapshot>>> {
    Ok(Json(notes::history(&db, &access.file_id, query.limit).await?))
}
