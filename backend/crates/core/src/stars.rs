//! Starred files (R5.2; port of `actions/stars.ts`).

use serde::Serialize;
use sqlx::PgPool;

use crate::access::{AccessUser, require};
use crate::error::AppResult;
use crate::model::Role;
use crate::redis::RedisHandle;

/// `{ fileId, starred }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StarResult {
    /// The file.
    pub file_id: String,
    /// The new state.
    pub starred: bool,
}

/// Star (any readable file) or unstar a file; idempotent (`setStarred`).
pub async fn set_starred(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
    starred: bool,
) -> AppResult<StarResult> {
    if starred {
        require(db, redis, Some(user), file_id, Role::Guest).await?;
        sqlx::query!(
            r#"INSERT INTO file_star ("userId", "fileId") VALUES ($1, $2) ON CONFLICT DO NOTHING"#,
            user.id,
            file_id
        )
        .execute(db)
        .await?;
    } else {
        sqlx::query!(
            r#"DELETE FROM file_star WHERE "userId" = $1 AND "fileId" = $2"#,
            user.id,
            file_id
        )
        .execute(db)
        .await?;
    }
    Ok(StarResult {
        file_id: file_id.to_owned(),
        starred,
    })
}

/// Whether `user_id` starred the file (`isStarred`).
pub async fn is_starred(db: &PgPool, user_id: &str, file_id: &str) -> AppResult<bool> {
    Ok(sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM file_star WHERE "userId" = $1 AND "fileId" = $2) AS "starred!""#,
        user_id,
        file_id
    )
    .fetch_one(db)
    .await?)
}
