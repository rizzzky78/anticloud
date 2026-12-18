//! File mentions (R6.4; port of `actions/mentions.ts`). File managers only.

use anticloud_core::mentions::{self, Actor};
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::AuthUser;
use axum::extract::{Path, State};
use axum::routing::{delete, post};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use validator::Validate;

use super::notifications::Success;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{ClientIp, CurrentUser, ValidJson};

/// Mention routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/files/{id}/mentions", post(add_mention))
        .route("/api/v1/files/{id}/mentions/{user_id}", delete(remove_mention))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(add_mention, remove_mention))]
pub(crate) struct ApiDoc;

fn actor(user: &AuthUser) -> Actor<'_> {
    Actor {
        id: &user.id,
        role: user.role,
        name: &user.name,
    }
}

/// `POST /api/v1/files/{id}/mentions` body.
#[derive(Debug, Deserialize, Validate, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AddMentionBody {
    /// The user to mention.
    #[validate(length(min = 1, max = 128, message = "mentionedUserId is required"))]
    mentioned_user_id: String,
}

/// Mention a user on a file (ADMIN level on the file). Notifies the user (unless it is the
/// caller); on a mention-restricted file the mention grants access.
#[utoipa::path(
    post,
    path = "/api/v1/files/{id}/mentions",
    tag = "mentions",
    params(("id" = String, Path, description = "File id")),
    request_body = AddMentionBody,
    responses((status = 200, body = Success), (status = 403), (status = 404))
)]
pub async fn add_mention(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ClientIp(ip): ClientIp,
    Path(file_id): Path<String>,
    ValidJson(body): ValidJson<AddMentionBody>,
) -> ApiResult<Json<Success>> {
    mentions::add_mention(&db, &redis, actor(&user), &file_id, &body.mentioned_user_id, &ip).await?;
    Ok(Json(Success { success: true }))
}

/// Remove a mention (ADMIN level on the file). Idempotent.
#[utoipa::path(
    delete,
    path = "/api/v1/files/{id}/mentions/{user_id}",
    tag = "mentions",
    params(("id" = String, Path, description = "File id"), ("user_id" = String, Path, description = "Mentioned user id")),
    responses((status = 200, body = Success), (status = 403), (status = 404))
)]
pub async fn remove_mention(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ClientIp(ip): ClientIp,
    Path((file_id, mentioned_user_id)): Path<(String, String)>,
) -> ApiResult<Json<Success>> {
    mentions::remove_mention(&db, &redis, actor(&user), &file_id, &mentioned_user_id, &ip).await?;
    Ok(Json(Success { success: true }))
}
