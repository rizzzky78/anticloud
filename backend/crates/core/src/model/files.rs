//! File content and metadata tables: `file`, `file_version`, `file_star`, `tag`, `file_tag`,
//! `file_mention`, `file_note`.

use sqlx::PgExecutor;

use super::{ScanStatus, Timestamp, Visibility};
use crate::error::AppResult;

/// One `file` row. MinIO owns the bytes; this row owns all relational truth.
///
/// `searchVector` (tsvector) is left out: sqlx has no decoder for it, and only full-text search
/// SQL touches it. No `Debug`: it carries the permanent URL token and the access password hash.
#[derive(Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct File {
    /// uuid v4 primary key (text).
    pub id: String,
    /// Owner; `None` = unowned (owner deleted or system upload).
    pub owner_id: Option<String>,
    /// User-visible name.
    pub display_name: String,
    /// Normalised folder path (`/` or `/a/b`).
    pub folder_path: String,
    /// Internal MinIO key of the current content.
    pub object_key: String,
    /// Stored MIME type.
    pub mime_type: String,
    /// Content size in bytes.
    pub size: i64,
    /// Current content version number.
    pub version: i32,
    /// Who uploaded the current content.
    pub content_uploaded_by_id: Option<String>,
    /// When the current content was uploaded.
    pub content_updated_at: Timestamp,
    /// MinIO key of the WebP preview.
    pub thumbnail_key: Option<String>,
    /// When preview generation gave up for the current content.
    pub thumbnail_failed_at: Option<Timestamp>,
    /// Hex SHA-256 of the current content.
    pub sha256: Option<String>,
    /// Antivirus verdict; `None` = never scanned.
    pub scan_status: Option<ScanStatus>,
    /// Signature name when infected.
    pub scan_signature: Option<String>,
    /// When the verdict was recorded.
    pub scanned_at: Option<Timestamp>,
    /// Engine and version that produced the verdict.
    pub scan_engine: Option<String>,
    /// Visibility.
    pub visibility: Visibility,
    /// Legacy flag; no longer affects access.
    pub guest_access: bool,
    /// Whether the file refuses edits.
    pub is_read_only: bool,
    /// Whether only mentioned users (plus grants) may read it.
    pub is_mention_restricted: bool,
    /// Permanent URL token (secret).
    pub permanent_url_token: Option<String>,
    /// `scrypt:` hash of the access password (secret).
    pub access_password_hash: Option<String>,
    /// TTL expiry.
    pub expires_at: Option<Timestamp>,
    /// Soft-delete time.
    pub deleted_at: Option<Timestamp>,
    /// Source file of a derived file (compression output).
    pub derived_from_id: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl File {
    /// Load a file by id (soft-deleted rows included). Doubles as the compile-time schema guard for
    /// `file` (R1.3): it names every column, so a renamed, retyped or dropped column fails
    /// `cargo sqlx prepare`.
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "ownerId" AS owner_id, "displayName" AS display_name,
                "folderPath" AS folder_path, "objectKey" AS object_key, "mimeType" AS mime_type, size,
                version, "contentUploadedById" AS content_uploaded_by_id,
                "contentUpdatedAt" AS content_updated_at, "thumbnailKey" AS thumbnail_key,
                "thumbnailFailedAt" AS thumbnail_failed_at, sha256,
                "scanStatus" AS "scan_status: ScanStatus", "scanSignature" AS scan_signature,
                "scannedAt" AS scanned_at, "scanEngine" AS scan_engine,
                visibility AS "visibility: Visibility", "guestAccess" AS guest_access,
                "isReadOnly" AS is_read_only, "isMentionRestricted" AS is_mention_restricted,
                "permanentUrlToken" AS permanent_url_token,
                "accessPasswordHash" AS access_password_hash, "expiresAt" AS expires_at,
                "deletedAt" AS deleted_at, "derivedFromId" AS derived_from_id,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM file WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `file_version` row: superseded content of a file.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FileVersion {
    /// cuid primary key.
    pub id: String,
    /// The file this content belonged to.
    pub file_id: String,
    /// Version number of this content.
    pub version: i32,
    /// MinIO key of this content.
    pub object_key: String,
    /// Stored MIME type.
    pub mime_type: String,
    /// Content size in bytes.
    pub size: i64,
    /// Hex SHA-256.
    pub sha256: Option<String>,
    /// Antivirus verdict carried over from the file.
    pub scan_status: Option<ScanStatus>,
    /// Signature name when infected.
    pub scan_signature: Option<String>,
    /// When the verdict was recorded.
    pub scanned_at: Option<Timestamp>,
    /// Engine and version that produced the verdict.
    pub scan_engine: Option<String>,
    /// Who uploaded this content.
    pub uploaded_by_id: Option<String>,
    /// When this content was originally uploaded.
    pub uploaded_at: Timestamp,
    /// When this content was superseded.
    pub created_at: Timestamp,
}

impl FileVersion {
    /// Load a version by id; also the schema guard for `file_version` (see [`File::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "fileId" AS file_id, version, "objectKey" AS object_key,
                "mimeType" AS mime_type, size, sha256, "scanStatus" AS "scan_status: ScanStatus",
                "scanSignature" AS scan_signature, "scannedAt" AS scanned_at,
                "scanEngine" AS scan_engine, "uploadedById" AS uploaded_by_id,
                "uploadedAt" AS uploaded_at, "createdAt" AS created_at
            FROM file_version WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `file_star` row: a user's favourite file.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FileStar {
    /// The user (primary key part).
    pub user_id: String,
    /// The file (primary key part).
    pub file_id: String,
    /// When it was starred.
    pub created_at: Timestamp,
}

impl FileStar {
    /// Load a star by its composite key; also the schema guard for `file_star` (see
    /// [`File::find`]).
    pub async fn find(db: impl PgExecutor<'_>, user_id: &str, file_id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT "userId" AS user_id, "fileId" AS file_id, "createdAt" AS created_at
            FROM file_star WHERE "userId" = $1 AND "fileId" = $2"#,
            user_id,
            file_id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `tag` row: a unique tag value.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Tag {
    /// cuid primary key.
    pub id: String,
    /// Normalised, unique tag text.
    pub value: String,
    /// Creation time.
    pub created_at: Timestamp,
}

impl Tag {
    /// Load a tag by id; also the schema guard for `tag` (see [`File::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, value, "createdAt" AS created_at FROM tag WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `file_tag` row: a tag attached to a file.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FileTag {
    /// The file (primary key part).
    pub file_id: String,
    /// The tag (primary key part).
    pub tag_id: String,
}

impl FileTag {
    /// Load a file tag by its composite key; also the schema guard for `file_tag` (see
    /// [`File::find`]).
    pub async fn find(db: impl PgExecutor<'_>, file_id: &str, tag_id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT "fileId" AS file_id, "tagId" AS tag_id
            FROM file_tag WHERE "fileId" = $1 AND "tagId" = $2"#,
            file_id,
            tag_id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `file_mention` row: a user mentioned on a file (also the grant of mention-restricted
/// files).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FileMention {
    /// cuid primary key.
    pub id: String,
    /// The file.
    pub file_id: String,
    /// The mentioned user.
    pub mentioned_user_id: String,
    /// Who added the mention.
    pub added_by_id: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
}

impl FileMention {
    /// Load a mention by id; also the schema guard for `file_mention` (see [`File::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "fileId" AS file_id, "mentionedUserId" AS mentioned_user_id,
                "addedById" AS added_by_id, "createdAt" AS created_at
            FROM file_mention WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `file_note` row: one version of a file's note (the current note is the highest version).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FileNote {
    /// cuid primary key.
    pub id: String,
    /// The file.
    pub file_id: String,
    /// Note version, unique per file.
    pub version: i32,
    /// Note text.
    pub body: String,
    /// Author.
    pub author_id: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
}

impl FileNote {
    /// Load a note version by id; also the schema guard for `file_note` (see [`File::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "fileId" AS file_id, version, body, "authorId" AS author_id,
                "createdAt" AS created_at
            FROM file_note WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}
