//! Anonymous upload into the folder of a REQUEST link (`POST /api/s/[token]/upload`).
//!
//! The link decides everything a visitor may not: its grant, expiry, upload count, per-file
//! size cap and allowed extensions, and the creator's live right to add files to the folder and
//! storage quota. Uploads are owned by, and count against, the link's creator. Storing the
//! bytes is `content::ingest_upload`, shared with the signed-in upload route.

use serde::Serialize;
use serde_json::json;
use sqlx::PgPool;
use tokio::io::AsyncRead;

use super::activity::{AccessRecord, record_share_access, truncate_utf16};
use super::public::Visitor;
use super::resolve::{ResolvedLink, ShareLinkFailure, share_access};
use crate::access::{AccessUser, assert_can_upload};
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::content::{MAX_UPLOAD_BYTES, NewUpload, ingest_upload};
use crate::ctx::Ctx;
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::model::{ScanStatus, ShareAccessEvent, ShareLinkKind, Visibility};
use crate::paths::{display_name_param, mime_type_param};
use crate::quota::assert_within_quota;
use crate::rate_limit::{RateLimit, check_rate_limit};
use crate::sniff::mime_for_extension;

/// Uploads per link and client address in the window.
const PER_CLIENT: RateLimit = RateLimit {
    max: 30,
    window_seconds: 600,
};
/// Uploads per link across all clients: rotating addresses cannot flood the folder.
const PER_LINK: RateLimit = RateLimit {
    max: 100,
    window_seconds: 600,
};
/// Longest uploader name kept, in UTF-16 units.
const UPLOADER_MAX_UTF16: usize = 80;
const NOT_ACCEPTING: &str = "This upload link is no longer accepting files";

/// The request headers the upload reads (values percent-decoded by the caller where the TS
/// route decodes them).
#[derive(Debug, Clone, Copy, Default)]
pub struct RequestUploadHeaders<'a> {
    /// `Content-Length`.
    pub content_length: Option<&'a str>,
    /// `X-Display-Name`, decoded.
    pub display_name: Option<&'a str>,
    /// `Content-Type`.
    pub content_type: Option<&'a str>,
    /// `X-Uploader-Name`, decoded (shown to the owner).
    pub uploader_name: Option<&'a str>,
}

/// `201` body of a drop upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RequestUploaded {
    /// Always `true`.
    pub ok: bool,
    /// Stored display name.
    pub name: String,
    /// Initial scan status (`PENDING` while scanning is on).
    pub scan_status: Option<ScanStatus>,
}

/// `extensionOf`: the lower-cased extension, `""` when there is none (or only a leading dot).
fn extension_of(name: &str) -> String {
    name.rfind('.')
        .filter(|dot| *dot > 0)
        .map(|dot| name[dot + 1..].to_lowercase())
        .unwrap_or_default()
}

/// `parseInt(Content-Length)`: a positive size within the link's cap and the 2 GiB hard cap.
fn checked_size(raw: Option<&str>, link_cap: Option<i64>) -> AppResult<u64> {
    let size = raw
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|s| *s > 0)
        .ok_or_else(|| AppError::bad_request("The file is empty"))?;
    let cap = link_cap
        .and_then(|c| u64::try_from(c).ok())
        .unwrap_or(MAX_UPLOAD_BYTES)
        .min(MAX_UPLOAD_BYTES);
    if size > cap {
        return Err(AppError::bad_request("The file is larger than this link allows"));
    }
    Ok(size)
}

/// Uploader name for the owner: control characters removed, trimmed, at most 80 units.
fn clean_uploader(raw: Option<&str>) -> String {
    let cleaned: String = raw
        .unwrap_or_default()
        .chars()
        .filter(|c| !(*c <= '\u{1f}' || *c == '\u{7f}'))
        .collect();
    truncate_utf16(cleaned.trim(), UPLOADER_MAX_UTF16)
}

/// Return a reserved upload slot (`uploadCount - 1`).
async fn release_slot(db: &PgPool, link_id: &str) {
    if let Err(err) = sqlx::query!(
        r#"UPDATE share_link SET "uploadCount" = "uploadCount" - 1 WHERE id = $1"#,
        link_id
    )
    .execute(db)
    .await
    {
        tracing::warn!(link_id, error = %err, "share upload slot not released");
    }
}

/// Releases the reserved slot if the upload does not finish, including when the client goes
/// away and the request future is dropped mid-stream (`reservedLinkId` in the TS `catch`).
struct SlotGuard {
    db: PgPool,
    link_id: Option<String>,
}

impl SlotGuard {
    fn keep(mut self) {
        self.link_id = None;
    }

    /// Give the slot back now, before the error reaches the client.
    async fn release(mut self) {
        if let Some(link_id) = self.link_id.take() {
            release_slot(&self.db, &link_id).await;
        }
    }
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        if let Some(link_id) = self.link_id.take() {
            let db = self.db.clone();
            tokio::spawn(async move { release_slot(&db, &link_id).await });
        }
    }
}

/// The link of a drop upload, checked: granted, a REQUEST link with a folder and a living
/// creator, and within the per-client and per-link upload rates.
async fn usable_request_link(ctx: &Ctx, visitor: Visitor<'_>, token: &str) -> AppResult<ResolvedLink> {
    let secret = &ctx.config.better_auth_secret;
    let access = match share_access(&ctx.db, secret, token, visitor.cookies).await? {
        Ok(access) => access,
        Err(ShareLinkFailure::NotFound) => {
            return Err(AppError::not_found("This upload link is not available"));
        }
        Err(_) => return Err(AppError::bad_request(NOT_ACCEPTING)),
    };
    if !access.granted {
        return Err(AppError::new(
            AppErrorCode::Unauthorized,
            "Open the link before uploading",
        ));
    }
    let resolved = access.resolved;
    if resolved.link.kind != ShareLinkKind::Request || resolved.folder.is_none() {
        return Err(AppError::not_found("Not an upload link"));
    }
    if resolved.created_by.is_none() {
        return Err(AppError::bad_request(NOT_ACCEPTING));
    }
    let link_id = &resolved.link.id;
    let per_client = check_rate_limit(
        &ctx.redis,
        &format!("share-upload:{link_id}:{}", visitor.ip),
        PER_CLIENT,
    )
    .await?;
    let per_link = check_rate_limit(&ctx.redis, &format!("share-upload:{link_id}"), PER_LINK).await?;
    if !per_client.allowed || !per_link.allowed {
        return Err(AppError::new(
            AppErrorCode::RateLimited,
            "Too many uploads. Try again in a few minutes.",
        ));
    }
    Ok(resolved)
}

/// The file a visitor offers, validated against the link.
struct OfferedFile {
    size: u64,
    display_name: String,
    declared_mime: String,
    uploader: String,
}

/// Size, name, type and extension checks of the drop upload.
fn offered_file(headers: RequestUploadHeaders<'_>, link: &crate::model::ShareLink) -> AppResult<OfferedFile> {
    let size = checked_size(headers.content_length, link.max_upload_bytes)?;
    let display_name = headers.display_name.map(display_name_param);
    let declared = mime_type_param(headers.content_type.unwrap_or("application/octet-stream"));
    let (Some(Ok(display_name)), Ok(declared)) = (display_name, declared) else {
        return Err(AppError::bad_request("Invalid file name or type"));
    };
    let allowed = link.allowed_extensions.as_deref().unwrap_or_default();
    if !allowed.is_empty() && !allowed.contains(&extension_of(&display_name)) {
        return Err(AppError::bad_request(format!(
            "Allowed file types: {}",
            allowed.join(", ")
        )));
    }
    // Anonymous content: an image/PDF extension must match the bytes too, not just the
    // client's Content-Type.
    let declared_mime = mime_for_extension(&display_name).map_or(declared, str::to_owned);
    Ok(OfferedFile {
        size,
        display_name,
        declared_mime,
        uploader: clean_uploader(headers.uploader_name),
    })
}

/// The creator must still be allowed to add files to the folder and have room for this one.
async fn assert_creator_can_receive(
    ctx: &Ctx,
    owner: AccessUser<'_>,
    folder_path: &str,
    size: u64,
) -> AppResult<()> {
    if assert_can_upload(&ctx.db, owner, folder_path).await.is_err() {
        return Err(AppError::bad_request(NOT_ACCEPTING));
    }
    let additional = i64::try_from(size).map_err(AppError::internal)?;
    let quota_mb = ctx.config.default_storage_quota_mb;
    if assert_within_quota(&ctx.db, &ctx.redis, quota_mb, Some(owner.id), additional)
        .await
        .is_err()
    {
        return Err(AppError::bad_request(
            "The owner of this link is out of storage space",
        ));
    }
    Ok(())
}

/// Reserve one upload slot atomically, so concurrent uploads respect `maxUploads`.
async fn reserve_slot(db: &PgPool, link: &crate::model::ShareLink) -> AppResult<SlotGuard> {
    let reserved = sqlx::query!(
        r#"UPDATE share_link SET "uploadCount" = "uploadCount" + 1, "lastAccessAt" = $3
        WHERE id = $1 AND "revokedAt" IS NULL AND ($2::int IS NULL OR "uploadCount" < $2)"#,
        link.id,
        link.max_uploads,
        chrono::Utc::now().naive_utc()
    )
    .execute(db)
    .await?;
    if reserved.rows_affected() != 1 {
        return Err(AppError::bad_request("This upload link has reached its limit"));
    }
    Ok(SlotGuard {
        db: db.clone(),
        link_id: Some(link.id.clone()),
    })
}

/// Access log, owner notification and audit entry; never fail the stored upload.
async fn record_upload(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    resolved: &ResolvedLink,
    file: &OfferedFile,
    file_id: &str,
) {
    let detail = if file.uploader.is_empty() {
        file.display_name.clone()
    } else {
        format!("{} (from {})", file.display_name, file.uploader)
    };
    let upload = AccessRecord {
        event: ShareAccessEvent::Upload,
        detail: Some(&detail),
        count_view: false,
        ip: visitor.ip,
        user_agent: visitor.user_agent,
    };
    record_share_access(&ctx.db, &ctx.redis, resolved, upload).await;
    let folder_path = resolved.folder.as_ref().map(|f| f.path.as_str());
    let entry = AuditEntry::new(AuditAction::ShareLinkUpload)
        .target(AuditTarget::File, file_id)
        .ip(visitor.ip)
        .metadata(json!({
            "linkId": resolved.link.id,
            "displayName": file.display_name,
            "size": file.size.to_string(),
            "folderPath": folder_path,
            "uploader": file.uploader,
        }));
    record(&ctx.db, entry).await;
}

/// `POST /api/s/[token]/upload`: check the link, then store the body as a file in its folder
/// owned by the link's creator. The body is streamed, never buffered.
pub async fn request_upload<R: AsyncRead + Unpin + Send>(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    token: &str,
    headers: RequestUploadHeaders<'_>,
    body: R,
) -> AppResult<RequestUploaded> {
    let resolved = usable_request_link(ctx, visitor, token).await?;
    let (Some(folder), Some(creator)) = (&resolved.folder, &resolved.created_by) else {
        return Err(AppError::bad_request(NOT_ACCEPTING));
    };
    let file = offered_file(headers, &resolved.link)?;
    let owner = AccessUser {
        id: &creator.id,
        role: creator.role,
    };
    assert_creator_can_receive(ctx, owner, &folder.path, file.size).await?;
    let slot = reserve_slot(&ctx.db, &resolved.link).await?;

    let new = NewUpload {
        owner_id: Some(&creator.id),
        uploader_id: None,
        display_name: &file.display_name,
        folder_path: &folder.path,
        visibility: Visibility::Private,
        declared_mime: &file.declared_mime,
        access_password_hash: None,
        expires_at: None,
        size: file.size,
    };
    let stored = match ingest_upload(ctx, &new, body).await {
        Ok(stored) => {
            slot.keep();
            stored
        }
        Err(err) => {
            slot.release().await;
            return Err(err);
        }
    };
    record_upload(ctx, visitor, &resolved, &file, &stored.id).await;
    Ok(RequestUploaded {
        ok: true,
        name: file.display_name,
        scan_status: stored.scan_status,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_names_and_uploaders_follow_typescript() {
        assert_eq!(checked_size(Some("10"), None).unwrap(), 10);
        assert_eq!(
            checked_size(None, None).unwrap_err().message(),
            "The file is empty"
        );
        assert_eq!(
            checked_size(Some("0"), None).unwrap_err().message(),
            "The file is empty"
        );
        assert_eq!(
            checked_size(Some("x"), None).unwrap_err().message(),
            "The file is empty"
        );
        assert_eq!(
            checked_size(Some("11"), Some(10)).unwrap_err().message(),
            "The file is larger than this link allows"
        );
        assert!(checked_size(Some(&(MAX_UPLOAD_BYTES + 1).to_string()), None).is_err());
        assert_eq!(extension_of("Report.PDF"), "pdf");
        assert_eq!(extension_of(".bashrc"), "");
        assert_eq!(extension_of("noext"), "");
        assert_eq!(clean_uploader(Some("  Jane\u{7} Doe  ")), "Jane Doe");
        assert_eq!(clean_uploader(None), "");
        assert_eq!(clean_uploader(Some(&"x".repeat(100))).len(), 80);
    }
}
