//! Full-text search (R6.6; port of `lib/search.ts`).
//!
//! - [`update_search_vector`] rebuilds a file's `searchVector` from its name (A), tags (B),
//!   mentioned usernames (C) and current note (D). Services call it at the same points as TS:
//!   create, rename, tag change, mention change, note save. [`index_file`] is both steps for
//!   the upload paths.
//! - [`invalidate_user_search_cache`] bumps the global `search:epoch`; every cached result
//!   page embeds it, so one bump orphans every user's cached pages. Other per-user caches of
//!   visibility-derived data key on [`current_search_epoch`] too.

use ::redis::AsyncCommands;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, NaiveDate, NaiveDateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, QueryBuilder};
use utoipa::ToSchema;

use crate::access::{self, AccessUser};
use crate::cache::{get_json, set_json};
use crate::error::{AppError, AppResult};
use crate::model::{Role, ScanStatus, Timestamp, Visibility};
use crate::redis::RedisHandle;
use crate::scan::{ScanBlock, ScanPolicy, ScannedContent, scan_block};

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

/// Make a new or changed file findable at once: rebuild its `searchVector`, then bump the
/// search epoch (`updateSearchVector(id).then(() => invalidateUserSearchCache())` in the TS
/// upload routes). Byte routes run it as a best-effort follow-up; a failure must not fail the
/// upload, so callers log the error instead of returning it.
pub async fn index_file(db: &PgPool, redis: &RedisHandle, file_id: &str) -> AppResult<()> {
    update_search_vector(db, file_id).await?;
    invalidate_user_search_cache(redis).await
}

/// Cached result-page lifetime.
const SEARCH_TTL_SECONDS: u64 = 300;
/// Results per page.
const SEARCH_LIMIT: usize = 50;
/// Tag filters kept from the query string.
const MAX_TAG_FILTERS: usize = 20;
/// Longest accepted cursor.
const MAX_CURSOR_LEN: usize = 1024;

/// Parse a date the way the TS code accepts one (`Date.parse` / `new Date(x)`) for the formats
/// the app sends: RFC 3339 (`toISOString`), a bare date (UTC midnight) or a zone-less date-time
/// (read as UTC, the server's zone). Anything else is `None`.
///
/// ponytail: JS also accepts free-form strings like `"Jan 5 2026"`; no client sends those.
#[must_use]
pub fn parse_js_date(raw: &str) -> Option<Timestamp> {
    let raw = raw.trim();
    if let Ok(at) = DateTime::parse_from_rfc3339(raw) {
        return Some(at.with_timezone(&Utc).naive_utc());
    }
    if let Ok(day) = NaiveDate::parse_from_str(raw, "%Y-%m-%d") {
        return day.and_hms_opt(0, 0, 0);
    }
    ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%dT%H:%M"]
        .iter()
        .find_map(|format| NaiveDateTime::parse_from_str(raw, format).ok())
}

/// [`parse_js_date`] for the end of a range: a bare date covers that whole day (UTC), so a file
/// made on the last chosen day is still inside the range.
#[must_use]
pub fn parse_range_end(raw: &str) -> Option<Timestamp> {
    match NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d") {
        Ok(day) => day.and_hms_micro_opt(23, 59, 59, 999_999),
        Err(_) => parse_js_date(raw),
    }
}

/// A date filter: the value as given (part of the cache hash, like TS) and its instant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DateBound {
    /// As received.
    pub raw: String,
    /// Parsed instant (UTC).
    pub at: Timestamp,
}

/// Validated search filters (`SearchFilters`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SearchFilters {
    /// Every tag must be on the file (lowercased, at most 20).
    pub tags: Vec<String>,
    /// Owner id.
    pub uploader_id: Option<String>,
    /// Exact MIME type.
    pub mime_type: Option<String>,
    /// `createdAt >= start`.
    pub start: Option<DateBound>,
    /// `createdAt <= end`.
    pub end: Option<DateBound>,
}

/// Raw filter parameters from the `/search` URL (`parseSearchFilters` input).
#[derive(Debug, Clone, Copy, Default)]
pub struct RawSearchFilters<'a> {
    /// Comma-separated tags.
    pub tags: Option<&'a str>,
    /// Owner id.
    pub uploader_id: Option<&'a str>,
    /// MIME type, `all` for none.
    pub mime_type: Option<&'a str>,
    /// Lower date bound.
    pub start: Option<&'a str>,
    /// Upper date bound.
    pub end: Option<&'a str>,
}

/// Normalise URL filter parameters (`parseSearchFilters`): tags trimmed, lowercased, empty
/// ones dropped, at most 20; `mimeType=all` and unparsable dates ignored.
#[must_use]
pub fn parse_search_filters(raw: RawSearchFilters<'_>) -> SearchFilters {
    let non_empty = |v: Option<&str>| v.filter(|v| !v.is_empty()).map(str::to_owned);
    let date = |v: Option<&str>, parse: fn(&str) -> Option<Timestamp>| {
        v.filter(|v| !v.is_empty()).and_then(|v| {
            parse(v).map(|at| DateBound {
                raw: v.to_owned(),
                at,
            })
        })
    };
    SearchFilters {
        tags: raw
            .tags
            .unwrap_or_default()
            .split(',')
            .map(|t| t.trim().to_lowercase())
            .filter(|t| !t.is_empty())
            .take(MAX_TAG_FILTERS)
            .collect(),
        uploader_id: non_empty(raw.uploader_id),
        mime_type: non_empty(raw.mime_type).filter(|m| m != "all"),
        start: date(raw.start, parse_js_date),
        end: date(raw.end, parse_range_end),
    }
}

/// The owner shown on a result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SearchOwner {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Username.
    pub username: Option<String>,
}

/// One search hit (`SearchResult`). Storage keys, tokens and scan internals are deliberately
/// absent: results reach every viewer, not only file managers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[allow(clippy::struct_excessive_bools, reason = "wire shape of the TS SearchResult")]
pub struct SearchResult {
    /// File id.
    pub id: String,
    /// Owner id.
    pub owner_id: Option<String>,
    /// Display name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string (it can exceed JS's safe integers).
    pub size: String,
    /// Content version.
    pub version: i32,
    /// Last content change (ISO-8601).
    pub content_updated_at: String,
    /// A worker-rendered preview exists for the current content.
    pub has_thumbnail: bool,
    /// Antivirus verdict.
    pub scan_status: Option<ScanStatus>,
    /// `INFECTED` / `SCAN_PENDING` when the scan gate withholds the bytes from this viewer.
    pub content_blocked: Option<String>,
    /// Owner.
    pub owner: Option<SearchOwner>,
    /// Tag values.
    pub tags: Vec<String>,
    /// Visibility.
    pub visibility: Visibility,
    /// Folder path.
    pub folder_path: String,
    /// Guest access flag.
    pub guest_access: bool,
    /// Read-only flag.
    pub is_read_only: bool,
    /// Mention-restricted flag.
    pub is_mention_restricted: bool,
    /// An access password is set.
    pub has_password: bool,
    /// The password must still be entered before the caller gets the content.
    pub locked: bool,
    /// The caller holds manage level: may rename, move, share and delete the file.
    pub can_manage: bool,
    /// Expiry (ISO-8601).
    pub expires_at: Option<String>,
    /// Soft-delete time (ISO-8601).
    pub deleted_at: Option<String>,
    /// Created (ISO-8601).
    pub created_at: String,
    /// Updated (ISO-8601).
    pub updated_at: String,
}

/// One page of results (`SearchPage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    /// The page, best match first.
    pub results: Vec<SearchResult>,
    /// Pass back as `cursor` for the next page; `null` on the last page.
    pub next_cursor: Option<String>,
}

/// Keyset position (`SearchCursor`): rank (text search only), `createdAt`, id.
#[derive(Debug, Serialize, Deserialize)]
struct Cursor {
    r: Option<serde_json::Number>,
    c: String,
    id: String,
}

fn encode_cursor(cursor: &Cursor) -> AppResult<String> {
    Ok(URL_SAFE_NO_PAD.encode(serde_json::to_vec(cursor)?))
}

/// Decode a cursor; anything malformed, or from the other search mode, means "first page".
fn decode_cursor(raw: Option<&str>, ranked: bool) -> Option<Cursor> {
    let raw = raw.filter(|r| !r.is_empty() && r.len() <= MAX_CURSOR_LEN)?;
    let bytes = URL_SAFE_NO_PAD.decode(raw.trim_end_matches('=')).ok()?;
    let cursor: Cursor = serde_json::from_slice(&bytes).ok()?;
    parse_js_date(&cursor.c)?;
    let finite_rank = cursor
        .r
        .as_ref()
        .and_then(serde_json::Number::as_f64)
        .is_some_and(f64::is_finite);
    (ranked == finite_rank).then_some(cursor)
}

/// Text-search terms of a query: lowercased words without tag/mention sigils, reduced to
/// letters, digits, `_` and inner hyphens (so no tsquery operator survives). The query quotes
/// each term, so Postgres splits `q4-2026` exactly as it did when it indexed the tag.
///
/// ponytail: JS keeps `\p{L}\p{N}_`; Rust's `is_alphanumeric` also keeps the few combining
/// marks Unicode lists as Alphabetic (e.g. Devanagari vowel signs), which only helps matching.
fn search_terms(query: &str) -> Vec<String> {
    query
        .to_lowercase()
        .split_whitespace()
        .map(|t| t.trim_start_matches(['#', '@']))
        .map(|t| {
            t.chars()
                .filter(|c| c.is_alphanumeric() || matches!(c, '_' | '-'))
                .collect::<String>()
        })
        .map(|t| t.trim_matches('-').to_owned())
        .filter(|t| !t.is_empty())
        .collect()
}

/// `%…%` with `%`, `_` and `\` escaped for `ILIKE`.
pub(crate) fn ilike_pattern(query: &str) -> String {
    let mut pattern = String::with_capacity(query.len() + 2);
    pattern.push('%');
    for c in query.chars() {
        if matches!(c, '%' | '_' | '\\') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

/// `ILIKE` pattern of a list's search box: `None` (no filter) for a missing or blank query.
/// NUL is dropped, since Postgres text cannot hold it.
pub(crate) fn filter_pattern(query: Option<&str>) -> Option<String> {
    let query = query?.replace('\0', "");
    let trimmed = crate::paths::js_trim(&query);
    (!trimmed.is_empty()).then(|| ilike_pattern(trimmed))
}

/// Append the rank expression (binds the tsquery again; a `WHERE` cannot use the alias).
fn push_rank(qb: &mut QueryBuilder<Postgres>, ts_query: Option<&str>) {
    match ts_query {
        Some(q) => {
            qb.push(r#"ts_rank(f."searchVector", to_tsquery('english', "#)
                .push_bind(q.to_owned())
                .push("))");
        }
        None => {
            qb.push("NULL::real");
        }
    }
}

/// Cache key input, shaped like the TS hash input `{query, filters, role, cursor}`.
fn cache_hash(query: &str, filters: &SearchFilters, role: Role, cursor: Option<&str>) -> AppResult<String> {
    let mut f = serde_json::Map::new();
    if !filters.tags.is_empty() {
        f.insert("tags".into(), filters.tags.clone().into());
    }
    if let Some(uploader) = &filters.uploader_id {
        f.insert("uploaderId".into(), uploader.clone().into());
    }
    if let Some(mime) = &filters.mime_type {
        f.insert("mimeType".into(), mime.clone().into());
    }
    if filters.start.is_some() || filters.end.is_some() {
        let mut range = serde_json::Map::new();
        if let Some(start) = &filters.start {
            range.insert("start".into(), start.raw.clone().into());
        }
        if let Some(end) = &filters.end {
            range.insert("end".into(), end.raw.clone().into());
        }
        f.insert("dateRange".into(), range.into());
    }
    let input = serde_json::json!({ "query": query, "filters": f, "role": role, "cursor": cursor });
    Ok(hex::encode(Sha256::digest(serde_json::to_vec(&input)?)))
}

/// Append the owner, MIME type, date-range and every-tag filters (alias `f`).
fn push_filters(qb: &mut QueryBuilder<Postgres>, filters: &SearchFilters) {
    if let Some(uploader) = &filters.uploader_id {
        qb.push(r#" AND f."ownerId" = "#).push_bind(uploader.clone());
    }
    if let Some(mime) = &filters.mime_type {
        qb.push(r#" AND f."mimeType" = "#).push_bind(mime.clone());
    }
    if let Some(start) = &filters.start {
        qb.push(r#" AND f."createdAt" >= "#).push_bind(start.at);
    }
    if let Some(end) = &filters.end {
        qb.push(r#" AND f."createdAt" <= "#).push_bind(end.at);
    }
    for tag in &filters.tags {
        qb.push(
            r#" AND EXISTS (SELECT 1 FROM file_tag ft JOIN tag t ON ft."tagId" = t.id WHERE ft."fileId" = f.id AND t.value = "#,
        )
        .push_bind(tag.clone())
        .push(")");
    }
}

/// Search the files `user` can read (`searchFiles`): full-text match on `searchVector` or a
/// display-name substring, the filters, keyset pages of 50 on `(rank, createdAt, id)` (no
/// query: `(createdAt, id)`), cached per user under the global epoch for 5 minutes.
#[tracing::instrument(skip_all)]
pub async fn search_files(
    db: &PgPool,
    redis: &RedisHandle,
    policy: ScanPolicy,
    user: AccessUser<'_>,
    query: &str,
    filters: &SearchFilters,
    cursor: Option<&str>,
) -> AppResult<SearchPage> {
    let epoch = current_search_epoch(redis).await?;
    let cache_key = format!(
        "search:{}:{epoch}:{}",
        user.id,
        cache_hash(query, filters, user.role, cursor)?
    );
    if let Some(cached) = get_json::<SearchPage>(redis, &cache_key).await? {
        return Ok(cached);
    }

    let raw_query = query.trim();
    let terms = search_terms(raw_query);
    let ts_query = terms
        .iter()
        .map(|t| format!("'{t}':*"))
        .collect::<Vec<_>>()
        .join(" & ");
    let ranked_query = (!raw_query.is_empty() && !ts_query.is_empty()).then_some(ts_query.as_str());
    let ranked = ranked_query.is_some();

    let mut qb = QueryBuilder::new("SELECT f.id, ");
    push_rank(&mut qb, ranked_query);
    qb.push(r#" AS rank, f."createdAt" AS created_at FROM "file" f WHERE "#);
    access::push_accessible_files(&mut qb, Some(user));
    if !raw_query.is_empty() {
        let pattern = ilike_pattern(raw_query);
        match ranked_query {
            Some(q) => {
                qb.push(r#" AND (f."searchVector" @@ to_tsquery('english', "#)
                    .push_bind(q.to_owned())
                    .push(r#") OR f."displayName" ILIKE "#)
                    .push_bind(pattern)
                    .push(")");
            }
            None => {
                qb.push(r#" AND f."displayName" ILIKE "#).push_bind(pattern);
            }
        }
    }
    push_filters(&mut qb, filters);
    if let Some(at) = decode_cursor(cursor, ranked) {
        qb.push(" AND (");
        if ranked {
            push_rank(&mut qb, ranked_query);
            qb.push(", ");
        }
        qb.push(r#"f."createdAt", f.id) < ("#);
        if let Some(rank) = &at.r {
            qb.push_bind(rank.to_string()).push("::real, ");
        }
        qb.push_bind(at.c)
            .push("::timestamptz AT TIME ZONE 'UTC', ")
            .push_bind(at.id)
            .push(")");
    }
    qb.push(if ranked {
        r#" ORDER BY rank DESC, f."createdAt" DESC, f.id DESC"#
    } else {
        r#" ORDER BY f."createdAt" DESC, f.id DESC"#
    });
    qb.push(" LIMIT ")
        .push_bind(i64::try_from(SEARCH_LIMIT + 1).unwrap_or(i64::MAX));

    let matches: Vec<(String, Option<f32>, Timestamp)> = qb.build_query_as().fetch_all(db).await?;
    let next_cursor = match matches.get(SEARCH_LIMIT - 1) {
        Some((id, rank, created_at)) if matches.len() > SEARCH_LIMIT => Some(encode_cursor(&Cursor {
            // Shortest float4 text, like Prisma's number for a `real` column.
            r: rank.and_then(|r| {
                r.to_string()
                    .parse::<f64>()
                    .ok()
                    .and_then(serde_json::Number::from_f64)
            }),
            c: iso(*created_at),
            id: id.clone(),
        })?),
        _ => None,
    };
    let ids: Vec<String> = matches
        .into_iter()
        .take(SEARCH_LIMIT)
        .map(|(id, ..)| id)
        .collect();
    let results = if ids.is_empty() {
        Vec::new()
    } else {
        load_results(db, policy, user, &ids).await?
    };

    let page = SearchPage { results, next_cursor };
    set_json(redis, &cache_key, &page, Some(SEARCH_TTL_SECONDS)).await?;
    Ok(page)
}

/// The result rows for `ids`, in that order.
async fn load_results(
    db: &PgPool,
    policy: ScanPolicy,
    user: AccessUser<'_>,
    ids: &[String],
) -> AppResult<Vec<SearchResult>> {
    let managed = access::filter_managed(db, user, ids).await?;
    let rows = sqlx::query!(
        r#"SELECT f.id AS "id!", f."ownerId" AS "owner_id?", f."displayName" AS "display_name!",
                  f."mimeType" AS "mime_type!", f.size AS "size!", f.version AS "version!",
                  f."contentUpdatedAt" AS "content_updated_at!",
                  f."thumbnailKey" IS NOT NULL AS "has_thumbnail!",
                  f."scanStatus" AS "scan_status?: ScanStatus",
                  f."contentUploadedById" AS "content_uploaded_by_id?",
                  f.visibility AS "visibility!: Visibility", f."folderPath" AS "folder_path!",
                  f."guestAccess" AS "guest_access!", f."isReadOnly" AS "is_read_only!",
                  f."isMentionRestricted" AS "is_mention_restricted!",
                  f."accessPasswordHash" IS NOT NULL AS "has_password!",
                  f."expiresAt" AS "expires_at?", f."deletedAt" AS "deleted_at?",
                  f."createdAt" AS "created_at!", f."updatedAt" AS "updated_at!",
                  u.id AS "owner_ref?", u.name AS "owner_name?", u.username AS "owner_username?",
                  coalesce((SELECT array_agg(t.value ORDER BY t.value)
                            FROM file_tag ft JOIN tag t ON t.id = ft."tagId"
                            WHERE ft."fileId" = f.id), '{}') AS "tags!"
           FROM "file" f LEFT JOIN "user" u ON u.id = f."ownerId"
           WHERE f.id = ANY($1)"#,
        ids,
    )
    .fetch_all(db)
    .await?;

    let mut results: Vec<SearchResult> = rows
        .into_iter()
        .map(|row| {
            let blocked = scan_block(
                policy,
                ScannedContent {
                    scan_status: row.scan_status,
                    uploader_id: row.content_uploaded_by_id.as_deref().or(row.owner_id.as_deref()),
                },
                Some(user.id),
            );
            let can_manage = managed.contains(&row.id);
            SearchResult {
                owner: row.owner_ref.zip(row.owner_name).map(|(id, name)| SearchOwner {
                    id,
                    name,
                    username: row.owner_username,
                }),
                id: row.id,
                owner_id: row.owner_id,
                display_name: row.display_name,
                mime_type: row.mime_type,
                size: row.size.to_string(),
                version: row.version,
                content_updated_at: iso(row.content_updated_at),
                has_thumbnail: row.has_thumbnail,
                scan_status: row.scan_status,
                content_blocked: blocked.map(|b| {
                    match b {
                        ScanBlock::Infected => "INFECTED",
                        ScanBlock::ScanPending => "SCAN_PENDING",
                    }
                    .to_owned()
                }),
                tags: row.tags,
                visibility: row.visibility,
                folder_path: row.folder_path,
                guest_access: row.guest_access,
                is_read_only: row.is_read_only,
                is_mention_restricted: row.is_mention_restricted,
                has_password: row.has_password,
                locked: row.has_password && !can_manage,
                can_manage,
                expires_at: row.expires_at.map(iso),
                deleted_at: row.deleted_at.map(iso),
                created_at: iso(row.created_at),
                updated_at: iso(row.updated_at),
            }
        })
        .collect();
    let position: std::collections::HashMap<&str, usize> =
        ids.iter().enumerate().map(|(i, id)| (id.as_str(), i)).collect();
    results.sort_by_key(|r| position.get(r.id.as_str()).copied().unwrap_or(usize::MAX));
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terms_drop_sigils_and_tsquery_operators() {
        assert_eq!(
            search_terms("  #Report @jane q4&|!(x) "),
            ["report", "jane", "q4x"]
        );
        assert_eq!(search_terms("&& | - '"), Vec::<String>::new());
        assert_eq!(search_terms("#q4-2026 -x- a'b"), ["q4-2026", "x", "ab"]);
    }

    #[test]
    fn ilike_escapes_wildcards() {
        assert_eq!(ilike_pattern(r"50%_a\b"), r"%50\%\_a\\b%");
    }

    #[test]
    fn filters_follow_parse_search_filters() {
        let filters = parse_search_filters(RawSearchFilters {
            tags: Some(" Q4, ,Finance "),
            uploader_id: Some(""),
            mime_type: Some("all"),
            start: Some("2026-01-05"),
            end: Some("not a date"),
        });
        let end = |raw| parse_range_end(raw).map(|at| at.to_string());
        assert_eq!(end("2026-01-05").as_deref(), Some("2026-01-05 23:59:59.999999"));
        assert_eq!(
            end("2026-01-05T10:00:00Z").as_deref(),
            Some("2026-01-05 10:00:00")
        );
        assert_eq!(filters.tags, ["q4", "finance"]);
        assert_eq!(filters.uploader_id, None);
        assert_eq!(filters.mime_type, None);
        assert_eq!(filters.start.unwrap().at.to_string(), "2026-01-05 00:00:00");
        assert_eq!(filters.end, None);
    }

    #[test]
    fn cursors_round_trip_and_reject_the_other_mode() {
        let cursor = Cursor {
            r: serde_json::Number::from_f64(0.060_792_7),
            c: "2026-01-05T10:00:00.000Z".into(),
            id: "f1".into(),
        };
        let raw = encode_cursor(&cursor).unwrap();
        // Same bytes as Buffer.from(JSON.stringify(c)).toString('base64url').
        assert_eq!(
            String::from_utf8(URL_SAFE_NO_PAD.decode(&raw).unwrap()).unwrap(),
            r#"{"r":0.0607927,"c":"2026-01-05T10:00:00.000Z","id":"f1"}"#
        );
        assert_eq!(decode_cursor(Some(&raw), true).unwrap().id, "f1");
        assert!(decode_cursor(Some(&raw), false).is_none());
        assert!(decode_cursor(Some("%%%"), true).is_none());
    }

    #[test]
    fn js_dates_parse_iso_and_bare_dates() {
        assert!(parse_js_date("2026-01-05T10:00:00.000Z").is_some());
        assert!(parse_js_date("2026-01-05T10:00").is_some());
        assert!(parse_js_date("05/01/2026").is_none());
    }
}
