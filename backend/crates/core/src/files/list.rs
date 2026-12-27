//! Keyset-paginated file listings (R5.1; port of `lib/file-list.ts`).
//!
//! Every view is scoped by the access predicate of R3.4 ([`push_accessible_files`]), so a
//! listing never shows a file the resolver would refuse. Cursors are the TS ones byte for
//! byte (`base64url(JSON.stringify({s,d,v,id}))` and `{d,id}`), so an infinite list that is
//! open during the cutover keeps paging.

use std::collections::HashSet;

use base64::Engine as _;
use base64::engine::general_purpose::{URL_SAFE_NO_PAD, URL_SAFE_NO_PAD_INDIFFERENT};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Postgres, QueryBuilder};

use crate::access::folders::push_isolation_gate;
use crate::access::{AccessUser, push_accessible_files, push_managed_files};
use crate::cache;
use crate::error::AppResult;
use crate::files::index::current_search_epoch;
use crate::files::{iso, parse_iso};
use crate::model::{Role, ScanStatus, Timestamp, Visibility};
use crate::redis::{Namespace, RedisHandle, key};
use crate::scan::{ScanBlock, ScanPolicy, ScannedContent, scan_block};

/// Default page of the folder view.
pub const DEFAULT_PAGE_SIZE: i64 = 50;
/// Default page of the recycle bin.
pub const TRASH_PAGE_SIZE: i64 = 100;
/// Soft-deleted files stay restorable for this long (`TRASH_RETENTION_MS`).
pub const TRASH_RETENTION_DAYS: i64 = 30;
/// Folder lists are cached this long under the search epoch.
const FOLDER_PATHS_TTL_SECONDS: u64 = 120;
/// Audit actions that count as working on a file for the Recent view.
const RECENT_ACTIONS: &[&str] = &[
    "file.upload",
    "file.view",
    "file.download",
    "file.replace",
    "file.rename",
    "file.move",
    "file.version_restore",
    "note.save",
    "tag.add",
];
/// Recent covers at most this many most-recently-touched files.
const RECENT_MAX_FILES: i64 = 500;

/// Date bucket of a row: `today`, `yesterday`, `this_week`, `this_month` or `YYYY-MM`.
/// Computed in Postgres with the TS expression, so both stacks bucket identically.
const BUCKET_EXPR: &str = r#"CASE
    WHEN f."createdAt" >= date_trunc('day', NOW()) THEN 'today'
    WHEN f."createdAt" >= date_trunc('day', NOW()) - INTERVAL '1 day' THEN 'yesterday'
    WHEN f."createdAt" >= date_trunc('week', NOW()) THEN 'this_week'
    WHEN f."createdAt" >= date_trunc('month', NOW()) THEN 'this_month'
    ELSE to_char(date_trunc('month', f."createdAt"), 'YYYY-MM')
END"#;

/// Sort of the folder view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum FileSort {
    /// Creation time, grouped in date buckets.
    #[default]
    Date,
    /// Case-insensitive name.
    Name,
    /// Size in bytes.
    Size,
}

impl FileSort {
    /// Cursor spelling.
    const fn as_str(self) -> &'static str {
        match self {
            Self::Date => "date",
            Self::Name => "name",
            Self::Size => "size",
        }
    }

    /// SQL sort key.
    const fn key_expr(self) -> &'static str {
        match self {
            Self::Date => r#"f."createdAt""#,
            Self::Name => r#"lower(f."displayName")"#,
            Self::Size => "f.size",
        }
    }
}

/// Sort direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum SortDir {
    /// Ascending.
    Asc,
    /// Descending.
    Desc,
}

impl SortDir {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Asc => "asc",
            Self::Desc => "desc",
        }
    }

    const fn flip(self) -> Self {
        match self {
            Self::Asc => Self::Desc,
            Self::Desc => Self::Asc,
        }
    }
}

/// One file in a listing (`FileListEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "row and wire shape of the TS record"
)]
pub struct FileListEntry {
    /// File id.
    pub id: String,
    /// Owner.
    pub owner_id: Option<String>,
    /// Display name.
    pub display_name: String,
    /// Stored MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// Visibility.
    pub visibility: Visibility,
    /// Folder path.
    pub folder_path: String,
    /// Legacy flag.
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
    /// Starred by the caller.
    pub starred: bool,
    /// Current content version.
    pub version: i32,
    /// A preview exists for the current content.
    pub has_thumbnail: bool,
    /// Antivirus verdict; `null` = never scanned.
    pub scan_status: Option<ScanStatus>,
    /// `INFECTED` / `SCAN_PENDING` when the gate withholds the bytes from the caller.
    pub content_blocked: Option<String>,
    /// Creation time (ISO).
    pub created_at: String,
    /// Last update time (ISO).
    pub updated_at: String,
    /// Date bucket key.
    pub bucket: String,
}

/// A labelled group of entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct FileBucket {
    /// Bucket key (`today`, `2024-03`, `all`, `starred`, ...).
    pub key: String,
    /// Human label (`This Week`, `March 2024`).
    pub label: String,
    /// Entries.
    pub files: Vec<FileListEntry>,
}

/// One page of the folder, starred or recent view (`FilePage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FilePage {
    /// Grouped entries.
    pub buckets: Vec<FileBucket>,
    /// Pass as `cursor` for the next page.
    pub next_cursor: Option<String>,
    /// Pass as `before` for the previous page.
    pub prev_cursor: Option<String>,
}

/// One recycle-bin entry (`DeletedFileEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFileEntry {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// Stored MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// Folder path.
    pub folder_path: String,
    /// When it was trashed (ISO).
    pub deleted_at: String,
}

/// One recycle-bin page (`DeletedFilePage`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DeletedFilePage {
    /// Entries, most recently deleted first.
    pub files: Vec<DeletedFileEntry>,
    /// Pass as `cursor` for older entries.
    pub next_cursor: Option<String>,
}

/// Folder view options (`ListOptions`).
#[derive(Debug, Clone, Default)]
pub struct ListOptions {
    /// Restrict to one folder.
    pub folder_path: Option<String>,
    /// Page size (default 50).
    pub page_size: Option<i64>,
    /// Rows to skip (the `?page=` browser of `/public`); ignored when a cursor is given.
    pub offset: Option<i64>,
    /// Rows after this cursor.
    pub cursor: Option<String>,
    /// Rows before this cursor.
    pub before: Option<String>,
    /// Sort (default date).
    pub sort: FileSort,
    /// Direction (default: name ascending, everything else descending).
    pub dir: Option<SortDir>,
}

/// A listing row.
#[derive(sqlx::FromRow)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "row and wire shape of the TS record"
)]
struct Row {
    id: String,
    owner_id: Option<String>,
    display_name: String,
    mime_type: String,
    size: i64,
    visibility: Visibility,
    folder_path: String,
    guest_access: bool,
    is_read_only: bool,
    is_mention_restricted: bool,
    has_password: bool,
    can_manage: bool,
    is_starred: bool,
    version: i32,
    has_thumbnail: bool,
    scan_status: Option<ScanStatus>,
    uploader_id: Option<String>,
    name_key: String,
    created_at: Timestamp,
    updated_at: Timestamp,
    bucket: String,
}

/// A listing row with the timestamp it is sorted on (starred, recent).
#[derive(sqlx::FromRow)]
struct TimedRow {
    #[sqlx(flatten)]
    row: Row,
    sort_at: Timestamp,
}

/// Push the listing columns; `can_manage` and `is_starred` are resolved for `user`.
fn push_select(qb: &mut QueryBuilder<Postgres>, user: Option<AccessUser<'_>>) {
    qb.push("SELECT ");
    match user {
        Some(user) => {
            qb.push("(");
            push_managed_files(qb, user);
            qb.push(
                r#") AS can_manage, EXISTS (SELECT 1 FROM file_star fs WHERE fs."fileId" = f.id AND fs."userId" = "#,
            )
            .push_bind(user.id.to_owned())
            .push(")");
        }
        None => {
            qb.push("false AS can_manage, false");
        }
    }
    qb.push(
        r#" AS is_starred, f.id, f."ownerId" AS owner_id, f."displayName" AS display_name,
        f."mimeType" AS mime_type, f.size, f.visibility,
        f."folderPath" AS folder_path, f."guestAccess" AS guest_access,
        f."isReadOnly" AS is_read_only, f."isMentionRestricted" AS is_mention_restricted,
        (f."accessPasswordHash" IS NOT NULL) AS has_password, f.version,
        (f."thumbnailKey" IS NOT NULL) AS has_thumbnail, f."scanStatus" AS scan_status,
        COALESCE(f."contentUploadedById", f."ownerId") AS uploader_id,
        lower(f."displayName") AS name_key, f."createdAt" AS created_at,
        f."updatedAt" AS updated_at, "#,
    )
    .push(BUCKET_EXPR)
    .push(" AS bucket");
}

/// The TS spelling of a gate decision.
pub(crate) const fn block_name(block: Option<ScanBlock>) -> Option<&'static str> {
    match block {
        Some(ScanBlock::Infected) => Some("INFECTED"),
        Some(ScanBlock::ScanPending) => Some("SCAN_PENDING"),
        None => None,
    }
}

impl Row {
    fn into_entry(self, policy: ScanPolicy, viewer_id: Option<&str>) -> FileListEntry {
        let block = scan_block(
            policy,
            ScannedContent {
                scan_status: self.scan_status,
                uploader_id: self.uploader_id.as_deref(),
            },
            viewer_id,
        );
        FileListEntry {
            id: self.id,
            owner_id: self.owner_id,
            display_name: self.display_name,
            mime_type: self.mime_type,
            size: self.size.to_string(),
            visibility: self.visibility,
            folder_path: self.folder_path,
            guest_access: self.guest_access,
            is_read_only: self.is_read_only,
            is_mention_restricted: self.is_mention_restricted,
            has_password: self.has_password,
            locked: self.has_password && !self.can_manage,
            can_manage: self.can_manage,
            starred: self.is_starred,
            version: self.version,
            has_thumbnail: self.has_thumbnail,
            scan_status: self.scan_status,
            content_blocked: block_name(block).map(str::to_owned),
            created_at: iso(self.created_at),
            updated_at: iso(self.updated_at),
            bucket: self.bucket,
        }
    }

    fn sort_key(&self, sort: FileSort) -> String {
        match sort {
            FileSort::Date => iso(self.created_at),
            FileSort::Name => self.name_key.clone(),
            FileSort::Size => self.size.to_string(),
        }
    }
}

const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

/// Human label of a bucket key (`bucketLabel`; `toLocaleDateString("en-US")` for months).
#[must_use]
pub fn bucket_label(key: &str) -> String {
    match key {
        "today" => "Today".to_owned(),
        "yesterday" => "Yesterday".to_owned(),
        "this_week" => "This Week".to_owned(),
        "this_month" => "This Month".to_owned(),
        _ => {
            let month = key
                .split_once('-')
                .and_then(|(year, month)| Some((year.parse::<i32>().ok()?, month.parse::<usize>().ok()?)))
                .and_then(|(year, month)| Some(format!("{} {year}", MONTHS.get(month.checked_sub(1)?)?)));
            month.unwrap_or_else(|| key.to_owned())
        }
    }
}

/// Group rows by bucket, keeping first-seen order.
fn group_rows(rows: Vec<Row>, policy: ScanPolicy, viewer_id: Option<&str>) -> Vec<FileBucket> {
    let mut buckets: Vec<FileBucket> = Vec::new();
    for row in rows {
        let key = row.bucket.clone();
        let entry = row.into_entry(policy, viewer_id);
        match buckets.iter_mut().find(|b| b.key == key) {
            Some(bucket) => bucket.files.push(entry),
            None => buckets.push(FileBucket {
                label: bucket_label(&key),
                key,
                files: vec![entry],
            }),
        }
    }
    buckets
}

/// Folder-view cursor payload; field order is the TS `JSON.stringify` order.
#[derive(Serialize, Deserialize)]
struct SortCursor {
    s: String,
    d: String,
    v: String,
    id: String,
}

/// Time cursor payload of trash, starred and recent.
#[derive(Serialize, Deserialize)]
struct TimeCursor {
    d: String,
    id: String,
}

fn encode<T: Serialize>(payload: &T) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(payload).unwrap_or_default())
}

fn decode<T: for<'de> Deserialize<'de>>(raw: Option<&str>, max_len: usize) -> Option<T> {
    let raw = raw.filter(|raw| !raw.is_empty() && raw.len() <= max_len)?;
    let bytes = URL_SAFE_NO_PAD_INDIFFERENT.decode(raw).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Decode a folder-view cursor; `None` when malformed or issued for another sort.
fn decode_sort_cursor(raw: Option<&str>, sort: FileSort, dir: SortDir) -> Option<SortCursor> {
    let cursor: SortCursor = decode(raw, 2048)?;
    if cursor.s != sort.as_str() || cursor.d != dir.as_str() {
        return None;
    }
    let valid = match sort {
        FileSort::Size => (1..=20).contains(&cursor.v.len()) && cursor.v.bytes().all(|b| b.is_ascii_digit()),
        FileSort::Date => parse_iso(&cursor.v).is_some(),
        FileSort::Name => true,
    };
    valid.then_some(cursor)
}

fn decode_time_cursor(raw: Option<&str>) -> Option<(Timestamp, String)> {
    let cursor: TimeCursor = decode(raw, 512)?;
    Some((parse_iso(&cursor.d)?, cursor.id))
}

/// Push the typed cursor value of `sort`.
fn push_key_value(qb: &mut QueryBuilder<Postgres>, sort: FileSort, value: &str) {
    match sort {
        FileSort::Size => {
            qb.push("(").push_bind(value.to_owned()).push("::bigint)");
        }
        FileSort::Date => {
            qb.push("(")
                .push_bind(value.to_owned())
                .push("::timestamptz AT TIME ZONE 'UTC')");
        }
        FileSort::Name => {
            qb.push_bind(value.to_owned());
        }
    }
}

/// One page of files `user` may see, keyset-paginated (`listFilesPage`). Anonymous callers
/// get public, unrestricted files only.
pub async fn list_files_page(
    db: &PgPool,
    policy: ScanPolicy,
    user: Option<AccessUser<'_>>,
    options: &ListOptions,
) -> AppResult<FilePage> {
    let page_size = options.page_size.unwrap_or(DEFAULT_PAGE_SIZE);
    let sort = options.sort;
    let dir = options.dir.unwrap_or(if sort == FileSort::Name {
        SortDir::Asc
    } else {
        SortDir::Desc
    });
    let after = decode_sort_cursor(options.cursor.as_deref(), sort, dir);
    let before = if after.is_some() {
        None
    } else {
        decode_sort_cursor(options.before.as_deref(), sort, dir)
    };
    let walking_back = before.is_some();
    let effective = if walking_back { dir.flip() } else { dir };
    let order = if effective == SortDir::Asc { "ASC" } else { "DESC" };
    let key_expr = sort.key_expr();

    let mut qb = QueryBuilder::new("");
    push_select(&mut qb, user);
    qb.push(" FROM file f WHERE ");
    push_accessible_files(&mut qb, user);
    if let Some(path) = &options.folder_path {
        qb.push(r#" AND f."folderPath" = "#).push_bind(path.clone());
    }
    if let Some(anchor) = after.as_ref().or(before.as_ref()) {
        let op = if effective == SortDir::Asc { ">" } else { "<" };
        qb.push(" AND (")
            .push(key_expr)
            .push(", f.id) ")
            .push(op)
            .push(" (");
        push_key_value(&mut qb, sort, &anchor.v);
        qb.push(", ").push_bind(anchor.id.clone()).push(")");
    }
    qb.push(" ORDER BY ")
        .push(key_expr)
        .push(" ")
        .push(order)
        .push(", f.id ")
        .push(order)
        .push(" LIMIT ")
        .push_bind(page_size + 1);
    if let Some(offset) = options.offset.filter(|_| after.is_none() && before.is_none()) {
        qb.push(" OFFSET ").push_bind(offset);
    }

    let mut rows: Vec<Row> = qb.build_query_as().fetch_all(db).await?;
    let has_more = i64::try_from(rows.len()).unwrap_or(i64::MAX) > page_size;
    rows.truncate(usize::try_from(page_size).unwrap_or(0));
    if walking_back {
        rows.reverse();
    }

    let cursor_of = |row: &Row| {
        encode(&SortCursor {
            s: sort.as_str().to_owned(),
            d: dir.as_str().to_owned(),
            v: row.sort_key(sort),
            id: row.id.clone(),
        })
    };
    let next_cursor = rows.last().filter(|_| walking_back || has_more).map(cursor_of);
    let prev_cursor = rows
        .first()
        .filter(|_| if walking_back { has_more } else { after.is_some() })
        .map(cursor_of);

    let viewer = user.map(|u| u.id);
    let buckets = match sort {
        FileSort::Date => group_rows(rows, policy, viewer),
        _ if rows.is_empty() => Vec::new(),
        _ => vec![FileBucket {
            key: "all".to_owned(),
            label: if sort == FileSort::Name {
                "By name"
            } else {
                "By size"
            }
            .to_owned(),
            files: rows
                .into_iter()
                .map(|row| row.into_entry(policy, viewer))
                .collect(),
        }],
    };
    Ok(FilePage {
        buckets,
        next_cursor,
        prev_cursor,
    })
}

/// Push `AND (ts, id) < (cursor)` for a time cursor.
fn push_time_cursor(
    qb: &mut QueryBuilder<Postgres>,
    cursor: Option<(Timestamp, String)>,
    ts: &'static str,
    id: &'static str,
) {
    if let Some((at, cursor_id)) = cursor {
        qb.push(" AND (")
            .push(ts)
            .push(", ")
            .push(id)
            .push(") < (")
            .push_bind(at)
            .push(", ")
            .push_bind(cursor_id)
            .push(")");
    }
}

/// One single-bucket page of a timed listing (`sidePage`).
fn side_page(
    mut rows: Vec<TimedRow>,
    page_size: i64,
    key: &str,
    label: &str,
    policy: ScanPolicy,
    viewer_id: &str,
) -> FilePage {
    let has_more = i64::try_from(rows.len()).unwrap_or(i64::MAX) > page_size;
    rows.truncate(usize::try_from(page_size).unwrap_or(0));
    let next_cursor = rows.last().filter(|_| has_more).map(|last| {
        encode(&TimeCursor {
            d: iso(last.sort_at),
            id: last.row.id.clone(),
        })
    });
    let buckets = if rows.is_empty() {
        Vec::new()
    } else {
        vec![FileBucket {
            key: key.to_owned(),
            label: label.to_owned(),
            files: rows
                .into_iter()
                .map(|r| r.row.into_entry(policy, Some(viewer_id)))
                .collect(),
        }]
    };
    FilePage {
        buckets,
        next_cursor,
        prev_cursor: None,
    }
}

/// Starred files the user can still read, most recently starred first
/// (`listStarredFilesPage`).
pub async fn list_starred_page(
    db: &PgPool,
    policy: ScanPolicy,
    user: AccessUser<'_>,
    cursor: Option<&str>,
    page_size: Option<i64>,
) -> AppResult<FilePage> {
    let page_size = page_size.unwrap_or(DEFAULT_PAGE_SIZE);
    let mut qb = QueryBuilder::new("");
    push_select(&mut qb, Some(user));
    qb.push(
        r#", s."createdAt" AS sort_at FROM file f JOIN file_star s ON s."fileId" = f.id AND s."userId" = "#,
    )
    .push_bind(user.id.to_owned())
    .push(" WHERE ");
    push_accessible_files(&mut qb, Some(user));
    push_time_cursor(
        &mut qb,
        decode_time_cursor(cursor),
        r#"s."createdAt""#,
        r#"s."fileId""#,
    );
    qb.push(r#" ORDER BY s."createdAt" DESC, s."fileId" DESC LIMIT "#)
        .push_bind(page_size + 1);
    let rows: Vec<TimedRow> = qb.build_query_as().fetch_all(db).await?;
    Ok(side_page(rows, page_size, "starred", "Starred", policy, user.id))
}

/// Files the user recently uploaded, opened or edited (audit trail, last 30 days), newest
/// activity first (`listRecentFilesPage`).
pub async fn list_recent_page(
    db: &PgPool,
    policy: ScanPolicy,
    user: AccessUser<'_>,
    cursor: Option<&str>,
    page_size: Option<i64>,
) -> AppResult<FilePage> {
    let page_size = page_size.unwrap_or(DEFAULT_PAGE_SIZE);
    let mut qb = QueryBuilder::new(
        r#"WITH recent AS (
            SELECT a."targetId" AS file_id, MAX(a."createdAt") AS last_at
            FROM audit_log a
            WHERE a."actorId" = "#,
    );
    qb.push_bind(user.id.to_owned())
        .push(r#" AND a."targetType" = 'file' AND a.action = ANY("#)
        .push_bind(RECENT_ACTIONS.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>())
        .push(
            r#") AND a."createdAt" > NOW() - INTERVAL '30 days'
            GROUP BY a."targetId" ORDER BY last_at DESC LIMIT "#,
        )
        .push_bind(RECENT_MAX_FILES)
        .push(") ");
    push_select(&mut qb, Some(user));
    qb.push(", r.last_at AS sort_at FROM recent r JOIN file f ON f.id = r.file_id WHERE ");
    push_accessible_files(&mut qb, Some(user));
    push_time_cursor(&mut qb, decode_time_cursor(cursor), "r.last_at", "r.file_id");
    qb.push(" ORDER BY r.last_at DESC, r.file_id DESC LIMIT ")
        .push_bind(page_size + 1);
    let rows: Vec<TimedRow> = qb.build_query_as().fetch_all(db).await?;
    Ok(side_page(rows, page_size, "recent", "Recent", policy, user.id))
}

/// One recycle-bin row.
#[derive(sqlx::FromRow)]
struct DeletedRow {
    id: String,
    display_name: String,
    mime_type: String,
    size: i64,
    folder_path: String,
    deleted_at: Option<Timestamp>,
}

/// Soft-deleted files the user may restore (manage level, whatever it comes from), still inside
/// the retention window, most recently deleted first (`listDeletedFilesForUser`). A superadmin
/// gets an admin's view here; `/admin/recycle-bin` shows them every file.
pub async fn list_deleted_page(
    db: &PgPool,
    user: AccessUser<'_>,
    cursor: Option<&str>,
    page_size: Option<i64>,
) -> AppResult<DeletedFilePage> {
    let page_size = page_size.unwrap_or(TRASH_PAGE_SIZE);
    let cutoff = crate::access::folders::now_utc() - chrono::Duration::days(TRASH_RETENTION_DAYS);
    let scope = AccessUser {
        role: if user.role == Role::Superadmin {
            Role::Admin
        } else {
            user.role
        },
        ..user
    };
    let mut qb = QueryBuilder::new(
        r#"SELECT f.id, f."displayName" AS display_name, f."mimeType" AS mime_type, f.size,
            f."folderPath" AS folder_path, f."deletedAt" AS deleted_at
        FROM file f WHERE f."deletedAt" > "#,
    );
    qb.push_bind(cutoff).push(" AND ");
    push_managed_files(&mut qb, scope);
    push_time_cursor(&mut qb, decode_time_cursor(cursor), r#"f."deletedAt""#, "f.id");
    qb.push(r#" ORDER BY f."deletedAt" DESC, f.id DESC LIMIT "#)
        .push_bind(page_size + 1);
    let mut rows: Vec<DeletedRow> = qb.build_query_as().fetch_all(db).await?;
    let has_more = i64::try_from(rows.len()).unwrap_or(i64::MAX) > page_size;
    rows.truncate(usize::try_from(page_size).unwrap_or(0));
    let next_cursor = rows.last().filter(|_| has_more).and_then(|last| {
        last.deleted_at.map(|at| {
            encode(&TimeCursor {
                d: iso(at),
                id: last.id.clone(),
            })
        })
    });
    let files = rows
        .into_iter()
        .map(|r| DeletedFileEntry {
            id: r.id,
            display_name: r.display_name,
            mime_type: r.mime_type,
            size: r.size.to_string(),
            folder_path: r.folder_path,
            deleted_at: r.deleted_at.map(iso).unwrap_or_default(),
        })
        .collect();
    Ok(DeletedFilePage { files, next_cursor })
}

/// Direct child folders of `current` among `all_paths` (`getImmediateSubfolders`).
#[must_use]
pub fn immediate_subfolders(current: &str, all_paths: &[String]) -> Vec<String> {
    let prefix = if current.ends_with('/') {
        current.to_owned()
    } else {
        format!("{current}/")
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for path in all_paths {
        if path == current {
            continue;
        }
        if let Some(first) = path.strip_prefix(&prefix).and_then(|rest| rest.split('/').next())
            && !first.is_empty()
        {
            let child = format!("{prefix}{first}");
            if seen.insert(child.clone()) {
                out.push(child);
            }
        }
    }
    out
}

/// Every folder path the user can see, from visible files and folder rows
/// (`listUserFolderPaths`). Cached per user and role under the search epoch.
pub async fn list_user_folder_paths(
    db: &PgPool,
    redis: &RedisHandle,
    user: Option<AccessUser<'_>>,
) -> AppResult<Vec<String>> {
    let epoch = current_search_epoch(redis).await.ok();
    let cache_key = epoch.map(|epoch| {
        let who = user.map_or_else(
            || "guest".to_owned(),
            |u| format!("{}:{}", u.id, role_name(u.role)),
        );
        key(Namespace::Folders, &[&who, &epoch])
    });
    if let Some(cache_key) = &cache_key
        && let Ok(Some(cached)) = cache::get_json::<Vec<String>>(redis, cache_key).await
    {
        return Ok(cached);
    }

    let mut qb = QueryBuilder::new(r#"SELECT DISTINCT f."folderPath" FROM file f WHERE "#);
    push_accessible_files(&mut qb, user);
    let file_paths: Vec<String> = qb.build_query_scalar().fetch_all(db).await?;
    let mut seen: HashSet<String> = HashSet::new();
    let mut paths: Vec<String> = Vec::new();
    for path in file_paths {
        if seen.insert(path.clone()) {
            paths.push(path);
        }
    }
    if let Some(user) = user {
        for path in visible_folder_rows(db, user).await? {
            if seen.insert(path.clone()) {
                paths.push(path);
            }
        }
    }
    if let Some(cache_key) = &cache_key
        && let Err(err) = cache::set_json(redis, cache_key, &paths, Some(FOLDER_PATHS_TTL_SECONDS)).await
    {
        tracing::warn!(error = %err, "failed to cache folder paths");
    }
    Ok(paths)
}

/// Prisma spelling of a role, for cache keys.
const fn role_name(role: Role) -> &'static str {
    match role {
        Role::Superadmin => "SUPERADMIN",
        Role::Admin => "ADMIN",
        Role::Editor => "EDITOR",
        Role::Viewer => "VIEWER",
        Role::Guest => "GUEST",
    }
}

/// Folder rows the user can see even without visible files: owned, dedicated or shared
/// folders and everything below them (`listVisibleFolderRows`). Superadmins see all.
async fn visible_folder_rows(db: &PgPool, user: AccessUser<'_>) -> AppResult<Vec<String>> {
    if user.role == Role::Superadmin {
        return Ok(sqlx::query_scalar!("SELECT path FROM folder")
            .fetch_all(db)
            .await?);
    }
    let id = || user.id.to_owned();
    let mut qb = QueryBuilder::new("SELECT fo.path FROM folder fo WHERE ");
    push_isolation_gate(&mut qb, Some(user), "fo.path");
    qb.push(
        r#" AND EXISTS (SELECT 1 FROM folder anc
        WHERE (fo.path = anc.path OR starts_with(fo.path, anc.path || '/'))
        AND (anc."ownerId" = "#,
    )
    .push_bind(id());
    qb.push(r#" OR anc."dedicatedUserId" = "#).push_bind(id());
    qb.push(
        r#" OR anc."dedicatedGroupId" IN (SELECT gmd."groupId" FROM group_member gmd WHERE gmd."userId" = "#,
    )
    .push_bind(id());
    qb.push(
        r#") OR EXISTS (SELECT 1 FROM folder_permission fop WHERE fop."folderId" = anc.id
        AND (fop."expiresAt" IS NULL OR fop."expiresAt" > NOW())
        AND (fop."userId" = "#,
    )
    .push_bind(id());
    qb.push(r#" OR fop."groupId" IN (SELECT gm."groupId" FROM group_member gm WHERE gm."userId" = "#)
        .push_bind(id());
    qb.push(")))))");
    Ok(qb.build_query_scalar().fetch_all(db).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_labels() {
        assert_eq!(bucket_label("today"), "Today");
        assert_eq!(bucket_label("this_week"), "This Week");
        assert_eq!(bucket_label("2024-03"), "March 2024");
        assert_eq!(bucket_label("1999-12"), "December 1999");
        assert_eq!(bucket_label("2024-13"), "2024-13");
        assert_eq!(bucket_label("all"), "all");
    }

    #[test]
    fn cursors_are_the_ts_bytes() {
        /* Buffer.from(JSON.stringify({s:"date",d:"desc",v:"2026-01-02T03:04:05.678Z",id:"f1"})).toString("base64url") */
        let cursor = encode(&SortCursor {
            s: "date".into(),
            d: "desc".into(),
            v: "2026-01-02T03:04:05.678Z".into(),
            id: "f1".into(),
        });
        assert_eq!(
            cursor,
            "eyJzIjoiZGF0ZSIsImQiOiJkZXNjIiwidiI6IjIwMjYtMDEtMDJUMDM6MDQ6MDUuNjc4WiIsImlkIjoiZjEifQ"
        );
        assert!(decode_sort_cursor(Some(&cursor), FileSort::Date, SortDir::Desc).is_some());
        assert!(decode_sort_cursor(Some(&cursor), FileSort::Date, SortDir::Asc).is_none());
        assert!(decode_sort_cursor(Some(&cursor), FileSort::Name, SortDir::Desc).is_none());
        assert!(decode_sort_cursor(Some("not base64!"), FileSort::Date, SortDir::Desc).is_none());

        let size = encode(&SortCursor {
            s: "size".into(),
            d: "desc".into(),
            v: "12x".into(),
            id: "f".into(),
        });
        assert!(decode_sort_cursor(Some(&size), FileSort::Size, SortDir::Desc).is_none());

        let time = encode(&TimeCursor {
            d: "2026-01-02T03:04:05.678Z".into(),
            id: "f1".into(),
        });
        assert_eq!(time, "eyJkIjoiMjAyNi0wMS0wMlQwMzowNDowNS42NzhaIiwiaWQiOiJmMSJ9");
        let (at, id) = decode_time_cursor(Some(&time)).unwrap();
        assert_eq!(
            (iso(at), id.as_str()),
            ("2026-01-02T03:04:05.678Z".to_owned(), "f1")
        );
    }

    #[test]
    fn subfolders() {
        let all: Vec<String> = ["/", "/a", "/a/b", "/a/b/c", "/ab", "/c/d"]
            .map(String::from)
            .into();
        assert_eq!(immediate_subfolders("/", &all), ["/a", "/ab", "/c"]);
        assert_eq!(immediate_subfolders("/a", &all), ["/a/b"]);
        assert_eq!(immediate_subfolders("/a/b/c", &all), Vec::<String>::new());
    }
}
