//! Tags and autocomplete (R6.4; ports of `actions/tags.ts` and `lib/tags.ts`).
//!
//! Tags are global lowercase words (`Tag.value` is unique) linked to files through
//! `file_tag`. Adding and removing need collaborator access ([`access::require_contributor`])
//! and a writable file. Suggestions come only from files the caller can read (a tag on someone's
//! private file is itself private), ranked by how many of those files carry the tag, and are
//! cached per user + prefix under an epoch that every tag change bumps.

use ::redis::AsyncCommands;
use chrono::Utc;
use serde_json::json;
use sqlx::{PgPool, QueryBuilder};

use crate::access::{self, AccessUser};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::cache::{get_json, set_json};
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::ids::new_cuid;
use crate::redis::{Namespace, RedisHandle, key};
use crate::search::{invalidate_user_search_cache, update_search_vector};

/// Longest tag, in UTF-16 code units like zod's `max(64)`.
pub const TAG_MAX_LEN: usize = 64;
/// Cached suggestion lifetime.
const SUGGEST_TTL_SECONDS: u64 = 5 * 60;

/// UTF-16 length, the unit zod's string `min`/`max` count.
fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Validate and normalise a tag to add (`addTagSchema.value`): 1–64 units, lowercased, then
/// only ASCII letters, digits, `_` and `-` (JS `/^[\w\-]+$/`).
pub fn normalize_new_tag(raw: &str) -> AppResult<String> {
    let value = normalize_tag_ref(raw)?;
    if !value
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(AppError::bad_request(
            "Tags may only contain letters, numbers, hyphens and underscores",
        ));
    }
    Ok(value)
}

/// Validate and normalise a tag to look up (`removeTagSchema.value`): 1–64 units, lowercased.
pub fn normalize_tag_ref(raw: &str) -> AppResult<String> {
    let len = utf16_len(raw);
    if len == 0 || len > TAG_MAX_LEN {
        return Err(AppError::bad_request("Tag must be 1 to 64 characters"));
    }
    Ok(raw.to_lowercase())
}

/// Validate and normalise an autocomplete prefix (`querySchema.q`): trimmed, 1–64 units,
/// lowercased.
pub fn normalize_prefix(raw: &str) -> AppResult<String> {
    normalize_tag_ref(raw.trim())
}

/// Load the read-only flag of a file, `404` when it does not exist.
async fn is_read_only(db: &PgPool, file_id: &str) -> AppResult<bool> {
    sqlx::query_scalar!(r#"SELECT "isReadOnly" FROM "file" WHERE id = $1"#, file_id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))
}

/// Refresh search and suggestions after a tag change, then audit it.
async fn after_change(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
    value: &str,
    action: AuditAction,
    ip: &str,
) -> AppResult<()> {
    update_search_vector(db, file_id).await?;
    invalidate_user_search_cache(redis).await?;
    bust_tag_suggestions(redis).await;
    audit::record(
        db,
        AuditEntry::new(action)
            .actor(user.id)
            .target(AuditTarget::File, file_id)
            .ip(ip)
            .metadata(json!({ "tag": value })),
    )
    .await;
    Ok(())
}

/// Tag a file (`addTag`). `value` must come from [`normalize_new_tag`]. Idempotent.
pub async fn add_tag(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
    value: &str,
    ip: &str,
) -> AppResult<()> {
    access::require_contributor(db, redis, user, file_id).await?;
    if is_read_only(db, file_id).await? {
        return Err(AppError::new(
            AppErrorCode::ReadOnly,
            "Cannot tag a read-only file",
        ));
    }
    // One statement: upsert the tag by value, then link it (both idempotent).
    sqlx::query!(
        r#"WITH t AS (
             INSERT INTO tag (id, value, "createdAt") VALUES ($1, $2, $3)
             ON CONFLICT (value) DO UPDATE SET value = EXCLUDED.value
             RETURNING id
           )
           INSERT INTO file_tag ("fileId", "tagId") SELECT $4, id FROM t
           ON CONFLICT DO NOTHING"#,
        new_cuid(),
        value,
        Utc::now().naive_utc(),
        file_id,
    )
    .execute(db)
    .await?;
    after_change(db, redis, user, file_id, value, AuditAction::TagAdd, ip).await
}

/// Untag a file (`removeTag`). `value` must come from [`normalize_tag_ref`]. The `Tag` row
/// stays; an unknown tag is a silent no-op (no audit entry), as in TS.
pub async fn remove_tag(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
    value: &str,
    ip: &str,
) -> AppResult<()> {
    access::require_contributor(db, redis, user, file_id).await?;
    if is_read_only(db, file_id).await? {
        return Err(AppError::new(
            AppErrorCode::ReadOnly,
            "Cannot modify tags on a read-only file",
        ));
    }
    let Some(tag_id) = sqlx::query_scalar!("SELECT id FROM tag WHERE value = $1", value)
        .fetch_optional(db)
        .await?
    else {
        return Ok(());
    };
    sqlx::query!(
        r#"DELETE FROM file_tag WHERE "fileId" = $1 AND "tagId" = $2"#,
        file_id,
        tag_id
    )
    .execute(db)
    .await?;
    after_change(db, redis, user, file_id, value, AuditAction::TagRemove, ip).await
}

/// The suggestion epoch key (`tags:epoch`).
fn epoch_key() -> String {
    key(Namespace::Tags, &[&"epoch"])
}

/// Tags starting with `prefix` on files `user` can read, most used first, then by value
/// (`suggestTags`). `prefix` is matched literally (`starts_with`, no `LIKE` wildcards).
///
/// ponytail: a revoked share can keep its tags in suggestions for up to the 5-minute TTL; bump
/// the epoch on permission changes if that ever matters.
pub async fn suggest_tags(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    prefix: &str,
    limit: u8,
) -> AppResult<Vec<String>> {
    let epoch: String = redis
        .conn()
        .get::<_, Option<String>>(epoch_key())
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "0".to_owned());
    let cache_key = key(Namespace::Tags, &[&"suggest", &epoch, &user.id, &limit, &prefix]);
    if let Ok(Some(cached)) = get_json::<Vec<String>>(redis, &cache_key).await {
        return Ok(cached);
    }

    let mut qb = QueryBuilder::new(
        r#"SELECT t.value FROM tag t
           JOIN file_tag ft ON ft."tagId" = t.id
           JOIN "file" f ON f.id = ft."fileId"
           WHERE starts_with(t.value, "#,
    );
    qb.push_bind(prefix.to_owned()).push(") AND ");
    access::push_accessible_files(&mut qb, Some(user));
    qb.push(" GROUP BY t.value ORDER BY count(*) DESC, t.value ASC LIMIT ")
        .push_bind(i64::from(limit));
    let values: Vec<String> = qb.build_query_scalar().fetch_all(db).await?;

    let _ = set_json(redis, &cache_key, &values, Some(SUGGEST_TTL_SECONDS)).await;
    Ok(values)
}

/// Invalidate every cached suggestion (`bustTagSuggestions`); best-effort.
pub async fn bust_tag_suggestions(redis: &RedisHandle) {
    let _: Result<i64, _> = redis.conn().incr(epoch_key(), 1).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_tags_are_lowercased_and_restricted_to_word_characters() {
        assert_eq!(normalize_new_tag("Q4-Report_2").unwrap(), "q4-report_2");
        assert!(normalize_new_tag("").is_err());
        assert!(normalize_new_tag("has space").is_err());
        assert!(normalize_new_tag("café").is_err());
        assert!(normalize_new_tag(&"a".repeat(65)).is_err());
        assert_eq!(normalize_new_tag(&"A".repeat(64)).unwrap(), "a".repeat(64));
        // KELVIN SIGN lowercases to ASCII `k` in JS too, so zod accepts it.
        assert_eq!(normalize_new_tag("\u{212A}m").unwrap(), "km");
    }

    #[test]
    fn tag_refs_skip_the_character_rule() {
        assert_eq!(normalize_tag_ref("Has Space").unwrap(), "has space");
        assert!(normalize_tag_ref("").is_err());
    }
}
