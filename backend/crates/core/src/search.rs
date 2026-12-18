//! Full-text search (R6.6; port of `lib/search.ts`).
//!
//! - [`update_search_vector`] rebuilds a file's `searchVector` from its name (A), tags (B),
//!   mentioned usernames (C) and current note (D). Services call it at the same points as TS:
//!   create, rename, tag change, mention change, note save.
//! - [`invalidate_user_search_cache`] bumps the global `search:epoch`; every cached result
//!   page embeds it, so one bump orphans every user's cached pages. Other per-user caches of
//!   visibility-derived data key on [`current_search_epoch`] too.

use ::redis::AsyncCommands;
use chrono::SecondsFormat;
use sqlx::PgPool;

use crate::error::{AppError, AppResult};
use crate::model::Timestamp;
use crate::redis::RedisHandle;

/// A UTC timestamp column as JS `Date#toISOString()` (`2026-01-05T10:00:00.000Z`), the wire
/// format of every TS DTO.
#[must_use]
pub fn iso(ts: Timestamp) -> String {
    ts.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// The global invalidation epoch (`SEARCH_EPOCH_KEY`).
pub const SEARCH_EPOCH_KEY: &str = "search:epoch";

/// Rebuild one file's `searchVector` (`updateSearchVector`). A missing file is a no-op.
pub async fn update_search_vector(db: &PgPool, file_id: &str) -> AppResult<()> {
    sqlx::query!(
        r#"UPDATE "file"
        SET "searchVector" =
          setweight(to_tsvector('english', coalesce("displayName", '')), 'A') ||
          setweight(to_tsvector('english', coalesce((
            SELECT string_agg(t.value, ' ')
            FROM file_tag ft
            JOIN tag t ON ft."tagId" = t.id
            WHERE ft."fileId" = file.id
          ), '')), 'B') ||
          setweight(to_tsvector('english', coalesce((
            SELECT string_agg(u.username, ' ')
            FROM file_mention fm
            JOIN "user" u ON fm."mentionedUserId" = u.id
            WHERE fm."fileId" = file.id
          ), '')), 'C') ||
          setweight(to_tsvector('english', coalesce((
            SELECT body
            FROM file_note fn
            WHERE fn."fileId" = file.id
            ORDER BY version DESC
            LIMIT 1
          ), '')), 'D')
        WHERE id = $1"#,
        file_id,
    )
    .execute(db)
    .await?;
    Ok(())
}

/// The current invalidation epoch (`currentSearchEpoch`), `"0"` before the first bump.
pub async fn current_search_epoch(redis: &RedisHandle) -> AppResult<String> {
    let epoch: Option<String> = redis
        .conn()
        .get(SEARCH_EPOCH_KEY)
        .await
        .map_err(AppError::internal)?;
    Ok(epoch.unwrap_or_else(|| "0".to_owned()))
}

/// Invalidate cached search results for everyone (`invalidateUserSearchCache`). Results
/// depend on other users' files and permissions, so the epoch is global; the TS `userId`
/// argument was only for call-site readability and is dropped.
pub async fn invalidate_user_search_cache(redis: &RedisHandle) -> AppResult<()> {
    let _: i64 = redis
        .conn()
        .incr(SEARCH_EPOCH_KEY, 1)
        .await
        .map_err(AppError::internal)?;
    Ok(())
}
