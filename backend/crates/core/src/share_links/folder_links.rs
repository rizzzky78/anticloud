//! Folder share links: what an anonymous visitor may browse below the shared folder
//! (`lib/share-folders.ts`).
//!
//! Paths in URLs are relative to the shared folder (`?dir=a/b`), so the owner's tree layout is
//! never exposed. Password-protected and mention-restricted files are left out: a folder link
//! must not bypass a per-file gate set by someone else. So are isolated folders below the shared
//! one: they are closed to non-members, and whoever manages the parent is not always a member.

use serde::Serialize;
use sqlx::PgPool;

use super::share_preview_kind;
use crate::error::AppResult;
use crate::model::{File, ScanStatus};
use crate::paths::normalize_folder_path;
use crate::scan::{ScanPolicy, ScannedContent, scan_block};

/// Files listed per directory (`MAX_DIR_FILES`).
pub const MAX_DIR_FILES: usize = 500;
/// Files per folder ZIP (`MAX_ZIP_FILES`).
pub const MAX_ZIP_FILES: usize = 5000;
/// Subfolder rows considered per listing (the TS `take: 5000`).
const MAX_CHILD_ROWS: i64 = 5000;

/// Absolute path for a `?dir=` value inside `root`, or `None` if it escapes (`resolveLinkDir`).
#[must_use]
pub fn resolve_link_dir(root: &str, dir: Option<&str>) -> Option<String> {
    let Some(dir) = dir.filter(|d| !d.is_empty()) else {
        return Some(root.to_owned());
    };
    let abs = normalize_folder_path(&format!("{root}/{dir}"))?;
    (abs == root || abs.starts_with(&format!("{root}/"))).then_some(abs)
}

/// `?dir=` value of an absolute path inside `root`; `""` for the root (`relativeDir`).
#[must_use]
pub fn relative_dir(root: &str, abs: &str) -> String {
    if abs == root {
        String::new()
    } else {
        abs.get(root.len() + 1..).unwrap_or_default().to_owned()
    }
}

/// One subfolder of a listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct ListedFolder {
    /// Folder name.
    pub name: String,
    /// Its `?dir=` value.
    pub dir: String,
}

/// One file of a listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListedFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string (TS `BigInt.toString()`).
    pub size: String,
    /// Last change, ISO 8601.
    pub updated_at: String,
    /// Inline viewer of the listing row (`previewKind`), `null` when the browser cannot show it.
    pub preview_kind: Option<&'static str>,
    /// The antivirus gate refuses the bytes.
    pub blocked: bool,
}

/// Immediate subfolders and files of a directory (`FolderLinkListing`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FolderLinkListing {
    /// Subfolders, by name.
    pub folders: Vec<ListedFolder>,
    /// Files, by display name.
    pub files: Vec<ListedFile>,
    /// More than [`MAX_DIR_FILES`] files exist.
    pub truncated: bool,
}

/// `toISOString()` of a stored UTC timestamp.
pub(crate) fn iso(ts: crate::model::Timestamp) -> String {
    ts.and_utc().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Immediate subfolders and files of `abs` visible through a link on `root`
/// (`listFolderLinkDir`).
pub async fn list_folder_link_dir(
    db: &PgPool,
    policy: ScanPolicy,
    root: &str,
    abs: &str,
) -> AppResult<FolderLinkListing> {
    let limit = i64::try_from(MAX_DIR_FILES + 1).unwrap_or(i64::MAX);
    let files = sqlx::query!(
        r#"SELECT id, "displayName" AS display_name, "mimeType" AS mime_type, size,
            "updatedAt" AS updated_at, "scanStatus" AS "scan_status: ScanStatus"
        FROM file
        WHERE "folderPath" = $1 AND "deletedAt" IS NULL AND "isMentionRestricted" = false
            AND "accessPasswordHash" IS NULL
            AND ("expiresAt" IS NULL OR "expiresAt" > (now() AT TIME ZONE 'UTC'))
            AND NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND starts_with(iso.path, $3 || '/')
                AND ("folderPath" = iso.path OR starts_with("folderPath", iso.path || '/')))
        ORDER BY "displayName" ASC
        LIMIT $2"#,
        abs,
        limit,
        root
    )
    .fetch_all(db)
    .await?;
    let nested = sqlx::query_scalar!(
        r#"SELECT DISTINCT "folderPath" FROM file
        WHERE starts_with("folderPath", $1 || '/') AND "deletedAt" IS NULL
            AND "isMentionRestricted" = false AND "accessPasswordHash" IS NULL
            AND ("expiresAt" IS NULL OR "expiresAt" > (now() AT TIME ZONE 'UTC'))
            AND NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND starts_with(iso.path, $3 || '/')
                AND ("folderPath" = iso.path OR starts_with("folderPath", iso.path || '/')))
        LIMIT $2"#,
        abs,
        MAX_CHILD_ROWS,
        root
    )
    .fetch_all(db)
    .await?;
    let rows = sqlx::query_scalar!(
        "SELECT path FROM folder fo WHERE starts_with(path, $1 || '/')
            AND NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND starts_with(iso.path, $3 || '/')
                AND (fo.path = iso.path OR starts_with(fo.path, iso.path || '/')))
        LIMIT $2",
        abs,
        MAX_CHILD_ROWS,
        root
    )
    .fetch_all(db)
    .await?;

    let mut names: Vec<String> = nested
        .iter()
        .chain(rows.iter())
        .filter_map(|p| p.get(abs.len() + 1..)?.split('/').next())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect();
    // ponytail: approximates `localeCompare` (case-insensitive first, then exact); an ICU
    // collator is the upgrade if accented names ever sort visibly differently.
    names.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    names.dedup();

    let truncated = files.len() > MAX_DIR_FILES;
    Ok(FolderLinkListing {
        folders: names
            .into_iter()
            .map(|name| ListedFolder {
                dir: relative_dir(root, &format!("{abs}/{name}")),
                name,
            })
            .collect(),
        files: files
            .into_iter()
            .take(MAX_DIR_FILES)
            .map(|f| {
                let content = ScannedContent {
                    scan_status: f.scan_status,
                    uploader_id: None,
                };
                let blocked = scan_block(policy, content, None).is_some();
                ListedFile {
                    preview_kind: share_preview_kind(&f.mime_type).filter(|_| !blocked),
                    id: f.id,
                    display_name: f.display_name,
                    mime_type: f.mime_type,
                    size: f.size.to_string(),
                    updated_at: iso(f.updated_at),
                    blocked,
                }
            })
            .collect(),
        truncated,
    })
}

/// One file of a folder link's subtree, or `None` if the link does not expose it
/// (`findFolderLinkFile`).
pub async fn find_folder_link_file(db: &PgPool, root: &str, file_id: &str) -> AppResult<Option<File>> {
    let exposed = sqlx::query_scalar!(
        r#"SELECT id FROM file
        WHERE id = $2 AND ("folderPath" = $1 OR starts_with("folderPath", $1 || '/'))
            AND "deletedAt" IS NULL AND "isMentionRestricted" = false AND "accessPasswordHash" IS NULL
            AND ("expiresAt" IS NULL OR "expiresAt" > (now() AT TIME ZONE 'UTC'))
            AND NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND starts_with(iso.path, $1 || '/')
                AND ("folderPath" = iso.path OR starts_with("folderPath", iso.path || '/')))"#,
        root,
        file_id
    )
    .fetch_optional(db)
    .await?;
    match exposed {
        Some(id) => File::find(db, &id).await,
        None => Ok(None),
    }
}

/// A file going into a folder ZIP.
#[derive(Debug, Clone)]
pub struct ZipCandidate {
    /// Display name.
    pub display_name: String,
    /// MinIO key of the content.
    pub object_key: String,
    /// Folder the file is in.
    pub folder_path: String,
    /// Antivirus verdict.
    pub scan_status: Option<ScanStatus>,
    /// Who uploaded the current content (else the owner).
    pub uploader_id: Option<String>,
}

/// Files of the subtree at `abs`, by folder then name, at most `MAX_ZIP_FILES + 1` so the
/// caller can tell "too many".
pub(crate) async fn zip_candidates(db: &PgPool, root: &str, abs: &str) -> AppResult<Vec<ZipCandidate>> {
    let limit = i64::try_from(MAX_ZIP_FILES + 1).unwrap_or(i64::MAX);
    Ok(sqlx::query_as!(
        ZipCandidate,
        r#"SELECT "displayName" AS display_name, "objectKey" AS object_key,
            "folderPath" AS folder_path, "scanStatus" AS "scan_status: ScanStatus",
            COALESCE("contentUploadedById", "ownerId") AS uploader_id
        FROM file
        WHERE ("folderPath" = $1 OR starts_with("folderPath", $1 || '/'))
            AND "deletedAt" IS NULL AND "isMentionRestricted" = false AND "accessPasswordHash" IS NULL
            AND ("expiresAt" IS NULL OR "expiresAt" > (now() AT TIME ZONE 'UTC'))
            AND NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND starts_with(iso.path, $3 || '/')
                AND ("folderPath" = iso.path OR starts_with("folderPath", iso.path || '/')))
        ORDER BY "folderPath" ASC, "displayName" ASC
        LIMIT $2"#,
        abs,
        limit,
        root
    )
    .fetch_all(db)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_dirs_stay_inside_the_root() {
        assert_eq!(resolve_link_dir("/a", None).as_deref(), Some("/a"));
        assert_eq!(resolve_link_dir("/a", Some("")).as_deref(), Some("/a"));
        assert_eq!(resolve_link_dir("/a", Some("b/c")).as_deref(), Some("/a/b/c"));
        assert_eq!(resolve_link_dir("/a", Some("../x")), None);
        assert_eq!(resolve_link_dir("/a", Some("b/../../ab")), None);
        assert_eq!(relative_dir("/a", "/a"), "");
        assert_eq!(relative_dir("/a", "/a/b/c"), "b/c");
    }
}
