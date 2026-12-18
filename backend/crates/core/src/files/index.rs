//! Search-index upkeep that file mutations trigger. The index itself is owned by
//! [`crate::search`]; this module only adds the log-and-continue epoch bump the R5 mutations use.

use crate::redis::RedisHandle;

pub use crate::search::{current_search_epoch, update_search_vector};

/// Orphan every cached search result and folder list (`invalidateUserSearchCache`). Called by
/// every write that can change what a user may see. Failures are logged, not raised: a stale
/// cache entry expires by TTL.
pub async fn bump_search_epoch(redis: &RedisHandle) {
    if let Err(err) = crate::search::invalidate_user_search_cache(redis).await {
        tracing::warn!(error = ?err.source_error(), "failed to bump the search epoch");
    }
}
