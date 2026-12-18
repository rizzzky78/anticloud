//! Search-index upkeep that file mutations trigger (`updateSearchVector`,
//! `invalidateUserSearchCache`, `currentSearchEpoch` of `lib/search.ts`).
//!
//! These live here, not in `core::search` (W3-C), so R5 mutations can call them before the
//! search port lands; `core::search` reuses them.

use ::redis::AsyncCommands;
use sqlx::PgPool;

use crate::error::{AppError, AppResult};
use crate::redis::RedisHandle;

/// The global search invalidation epoch key.
const SEARCH_EPOCH_KEY: &str = "search:epoch";

/// Current search epoch (`"0"` when never bumped). Per-user caches of visibility-derived data
/// (search results, folder lists) embed it in their key.
pub async fn current_search_epoch(redis: &RedisHandle) -> AppResult<String> {
    let epoch: Option<String> = redis
        .conn()
        .get(SEARCH_EPOCH_KEY)
        .await
        .map_err(AppError::internal)?;
    Ok(epoch.unwrap_or_else(|| "0".to_owned()))
}

/// Orphan every cached search result and folder list (`invalidateUserSearchCache`). Called by
/// every write that can change what a user may see. Failures are logged, not raised: a stale
/// cache entry expires by TTL.
pub async fn bump_search_epoch(redis: &RedisHandle) {
    let bumped: Result<i64, _> = redis.conn().incr(SEARCH_EPOCH_KEY, 1).await;
    if let Err(err) = bumped {
        tracing::warn!(error = %err, "failed to bump the search epoch");
    }
}

/// Recompute a file's `searchVector` from its name, tags, mentions and latest note.
pub async fn update_search_vector(db: &PgPool, file_id: &str) -> AppResult<()> {
    sqlx::query!(
        r#"UPDATE file
        SET "searchVector" =
            setweight(to_tsvector('english', coalesce("displayName", '')), 'A') ||
            setweight(to_tsvector('english', coalesce((
                SELECT string_agg(t.value, ' ')
                FROM file_tag ft JOIN tag t ON ft."tagId" = t.id
                WHERE ft."fileId" = file.id
            ), '')), 'B') ||
            setweight(to_tsvector('english', coalesce((
                SELECT string_agg(u.username, ' ')
                FROM file_mention fm JOIN "user" u ON fm."mentionedUserId" = u.id
                WHERE fm."fileId" = file.id
            ), '')), 'C') ||
            setweight(to_tsvector('english', coalesce((
                SELECT body FROM file_note fn WHERE fn."fileId" = file.id ORDER BY version DESC LIMIT 1
            ), '')), 'D')
        WHERE id = $1"#,
        file_id
    )
    .execute(db)
    .await?;
    Ok(())
}
