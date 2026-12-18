//! External sharing tables: `share_link`, `share_link_access`, `drive_link`.

use sqlx::PgExecutor;

use super::{DriveSharing, DriveSyncStatus, ShareAccessEvent, ShareLinkKind, Timestamp};
use crate::error::AppResult;

/// One `share_link` row: a public link to a file, a folder, or an upload drop box.
///
/// No `Debug`: `token` (hashed, or plain for legacy links) and `password_hash` are secrets.
#[derive(Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct ShareLink {
    /// cuid primary key.
    pub id: String,
    /// Target kind.
    pub kind: ShareLinkKind,
    /// Target file (`File` links).
    pub file_id: Option<String>,
    /// Target folder (`Folder` and `Request` links).
    pub folder_id: Option<String>,
    /// Hex SHA-256 of the URL token, or the plain token for legacy links.
    pub token: String,
    /// Nonce the URL token is derived from (`None` = legacy link).
    pub token_nonce: Option<String>,
    /// Manager-facing label.
    pub label: Option<String>,
    /// Creator.
    pub created_by_id: Option<String>,
    /// Expiry.
    pub expires_at: Option<Timestamp>,
    /// `scrypt:` hash of the link password.
    pub password_hash: Option<String>,
    /// Download cap.
    pub max_downloads: Option<i32>,
    /// Downloads so far.
    pub download_count: i32,
    /// Open cap.
    pub max_views: Option<i32>,
    /// Opens so far.
    pub view_count: i32,
    /// `false` = view-only.
    pub allow_download: bool,
    /// Email the link was sent to.
    pub recipient_email: Option<String>,
    /// Whether opening needs an emailed one-time code.
    pub require_otp: bool,
    /// Per-file size cap of request links.
    pub max_upload_bytes: Option<i64>,
    /// Allowed extensions of request links (lowercase, no dot; empty = any). The column is a
    /// nullable array whose default is `{}`.
    pub allowed_extensions: Option<Vec<String>>,
    /// Upload cap of request links.
    pub max_uploads: Option<i32>,
    /// Uploads so far.
    pub upload_count: i32,
    /// Revocation time.
    pub revoked_at: Option<Timestamp>,
    /// Last successful access.
    pub last_access_at: Option<Timestamp>,
    /// Creation time.
    pub created_at: Timestamp,
}

impl ShareLink {
    /// Load a share link by id. Doubles as the compile-time schema guard for `share_link` (R1.3):
    /// it names every column, so a renamed, retyped or dropped column fails `cargo sqlx prepare`.
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, kind AS "kind: ShareLinkKind", "fileId" AS file_id, "folderId" AS folder_id,
                token, "tokenNonce" AS token_nonce, label, "createdById" AS created_by_id,
                "expiresAt" AS expires_at, "passwordHash" AS password_hash,
                "maxDownloads" AS max_downloads, "downloadCount" AS download_count,
                "maxViews" AS max_views, "viewCount" AS view_count,
                "allowDownload" AS allow_download, "recipientEmail" AS recipient_email,
                "requireOtp" AS require_otp, "maxUploadBytes" AS max_upload_bytes,
                "allowedExtensions" AS allowed_extensions, "maxUploads" AS max_uploads,
                "uploadCount" AS upload_count, "revokedAt" AS revoked_at,
                "lastAccessAt" AS last_access_at, "createdAt" AS created_at
            FROM share_link WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `share_link_access` row: a coarse access-log entry (truncated IP, shortened agent).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct ShareLinkAccess {
    /// cuid primary key.
    pub id: String,
    /// The link.
    pub link_id: String,
    /// What happened.
    pub event: ShareAccessEvent,
    /// Network of the visitor (/24 or /48).
    pub ip: Option<String>,
    /// Shortened user agent.
    pub user_agent: Option<String>,
    /// Item accessed inside a folder link, or the uploaded file name.
    pub detail: Option<String>,
    /// Event time.
    pub created_at: Timestamp,
}

impl ShareLinkAccess {
    /// Load an access entry by id; also the schema guard for `share_link_access` (see
    /// [`ShareLink::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "linkId" AS link_id, event AS "event: ShareAccessEvent", ip,
                "userAgent" AS user_agent, detail, "createdAt" AS created_at
            FROM share_link_access WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `drive_link` row: a file mirrored to its owner's Google Drive.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct DriveLink {
    /// cuid primary key.
    pub id: String,
    /// The mirrored file (unique).
    pub file_id: String,
    /// The user whose Google account holds the copy.
    pub user_id: String,
    /// Drive file id once uploaded.
    pub drive_file_id: Option<String>,
    /// Drive web link.
    pub web_view_link: Option<String>,
    /// Who may open the Drive copy.
    pub sharing: DriveSharing,
    /// Mirror state.
    pub status: DriveSyncStatus,
    /// Last failure while `status` is `Error`.
    pub last_error: Option<String>,
    /// Storage key of the content last uploaded.
    pub synced_object_key: Option<String>,
    /// Last successful sync.
    pub synced_at: Option<Timestamp>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl DriveLink {
    /// Load a Drive link by id; also the schema guard for `drive_link` (see [`ShareLink::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "fileId" AS file_id, "userId" AS user_id, "driveFileId" AS drive_file_id,
                "webViewLink" AS web_view_link, sharing AS "sharing: DriveSharing",
                status AS "status: DriveSyncStatus", "lastError" AS last_error,
                "syncedObjectKey" AS synced_object_key, "syncedAt" AS synced_at,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM drive_link WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}
