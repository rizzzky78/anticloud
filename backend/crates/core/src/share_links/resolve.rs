//! Token resolution, browser grants and the atomic view/download caps (`lib/share-links.ts`).

use secrecy::SecretString;
use serde::Serialize;
use sqlx::PgPool;

use crate::crypto::{
    constant_time_eq, grant_cookie_name, grant_cookie_value, hash_share_token, share_token_from_nonce,
};
use crate::error::AppResult;
use crate::model::{File, Role, ShareLink, ShareLinkKind};
use crate::session::cookie_value;

/// Longest URL token accepted; anything longer is not one of ours.
pub const MAX_TOKEN_LEN: usize = 128;
/// Lifetime of a grant cookie in seconds (`GRANT_COOKIE_MAX_AGE`, 12 hours).
pub const GRANT_COOKIE_MAX_AGE: u64 = 12 * 60 * 60;

/// The folder behind a folder or request link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkFolder {
    /// Folder row id.
    pub id: String,
    /// Absolute folder path.
    pub path: String,
    /// Folder name.
    pub name: String,
}

/// The user who created a link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LinkCreator {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// System role.
    pub role: Role,
}

/// A usable link with what it points at (`ResolvedShareLink`).
#[derive(Clone)]
pub struct ResolvedLink {
    /// The link row.
    pub link: ShareLink,
    /// The live file of a FILE link.
    pub file: Option<File>,
    /// The folder of a FOLDER or REQUEST link.
    pub folder: Option<LinkFolder>,
    /// Creator, when the account still exists.
    pub created_by: Option<LinkCreator>,
}

impl ResolvedLink {
    /// Display name of what the link points at (`targetName`).
    #[must_use]
    pub fn target_name(&self) -> &str {
        if self.link.kind == ShareLinkKind::File {
            self.file.as_ref().map_or("a file", |f| f.display_name.as_str())
        } else {
            self.folder.as_ref().map_or("a folder", |f| f.name.as_str())
        }
    }
}

/// Why a token cannot be used (`ShareLinkFailure`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ShareLinkFailure {
    /// Unknown token, or the target is gone.
    NotFound,
    /// Turned off by its manager.
    Revoked,
    /// Past its expiry.
    Expired,
    /// A view, download or upload cap is used up.
    Exhausted,
}

/// A resolved link plus whether this browser may use it now (`ShareAccess`).
#[derive(Clone)]
pub struct ShareAccess {
    /// The link.
    pub resolved: ResolvedLink,
    /// Not gated, or this browser holds a valid grant cookie.
    pub granted: bool,
}

/// The URL token of a link: derived from its nonce, or the stored plain token of a legacy
/// link (`linkUrlToken`).
#[must_use]
pub fn link_url_token(link: &ShareLink, secret: &SecretString) -> String {
    link.token_nonce.as_deref().map_or_else(
        || link.token.clone(),
        |nonce| share_token_from_nonce(nonce, secret),
    )
}

/// `<origin>/s/<url token>` (`shareUrl`).
#[must_use]
pub fn share_url(origin: &str, link: &ShareLink, secret: &SecretString) -> String {
    format!("{origin}/s/{}", link_url_token(link, secret))
}

/// Password, emailed code or view cap: opening needs a grant (`isGated`).
#[must_use]
pub fn is_gated(link: &ShareLink) -> bool {
    link.password_hash.is_some() || link.require_otp || link.max_views.is_some()
}

/// The browser's grant cookie matches this link's token and password and has not run out.
#[must_use]
pub fn has_grant(link: &ShareLink, cookie_header: &str, secret: &SecretString) -> bool {
    let Some(value) = cookie_value(cookie_header, &grant_cookie_name(&link.id)) else {
        return false;
    };
    let Some(expires_at) = value.split('.').next().and_then(|v| v.parse::<i64>().ok()) else {
        return false;
    };
    if expires_at <= chrono::Utc::now().timestamp() {
        return false;
    }
    let expected = grant_cookie_value(
        &link.id,
        &link.token,
        link.password_hash.as_deref(),
        expires_at,
        secret,
    );
    constant_time_eq(value.as_bytes(), expected.as_bytes())
}

fn now() -> crate::model::Timestamp {
    chrono::Utc::now().naive_utc()
}

/// Find the link row of a URL token: hashed links match on the digest, legacy (nonce-less)
/// links on the plain token, and a digest presented as a token never matches a hashed row.
async fn find_by_token(db: &PgPool, token: &str) -> AppResult<Option<ShareLink>> {
    let hashed = hash_share_token(token);
    let mut id = sqlx::query_scalar!(
        r#"SELECT id FROM share_link WHERE token = $1 AND "tokenNonce" IS NOT NULL LIMIT 1"#,
        hashed
    )
    .fetch_optional(db)
    .await?;
    if id.is_none() {
        id = sqlx::query_scalar!(
            r#"SELECT id FROM share_link WHERE token = $1 AND "tokenNonce" IS NULL LIMIT 1"#,
            token
        )
        .fetch_optional(db)
        .await?;
    }
    match id {
        Some(id) => ShareLink::find(db, &id).await,
        None => Ok(None),
    }
}

/// Load what a link points at and who made it.
async fn load_parts(db: &PgPool, link: ShareLink) -> AppResult<ResolvedLink> {
    let file = match &link.file_id {
        Some(id) => File::find(db, id).await?,
        None => None,
    };
    let folder = match &link.folder_id {
        Some(id) => {
            sqlx::query_as!(LinkFolder, "SELECT id, path, name FROM folder WHERE id = $1", id)
                .fetch_optional(db)
                .await?
        }
        None => None,
    };
    let created_by = match &link.created_by_id {
        Some(id) => {
            sqlx::query_as!(
                LinkCreator,
                r#"SELECT id, name, role AS "role: Role" FROM "user" WHERE id = $1"#,
                id
            )
            .fetch_optional(db)
            .await?
        }
        None => None,
    };
    Ok(ResolvedLink {
        link,
        file,
        folder,
        created_by,
    })
}

/// Resolve a URL token to a usable link or the reason it cannot be used
/// (`resolveShareLink`). Deleted, expired and mention-restricted files never resolve; view
/// caps are checked by [`share_access`], because a browser holding a grant keeps access.
pub async fn resolve_share_link(
    db: &PgPool,
    token: &str,
) -> AppResult<Result<ResolvedLink, ShareLinkFailure>> {
    if token.is_empty() || token.encode_utf16().count() > MAX_TOKEN_LEN {
        return Ok(Err(ShareLinkFailure::NotFound));
    }
    let Some(link) = find_by_token(db, token).await? else {
        return Ok(Err(ShareLinkFailure::NotFound));
    };
    let resolved = load_parts(db, link).await?;
    Ok(check_state(resolved, now()))
}

/// The state rules of `resolveShareLink`, applied to a loaded link at `now`.
fn check_state(r: ResolvedLink, now: crate::model::Timestamp) -> Result<ResolvedLink, ShareLinkFailure> {
    let link = &r.link;
    if link.kind == ShareLinkKind::File {
        let usable = r.file.as_ref().is_some_and(|f| {
            f.deleted_at.is_none() && f.expires_at.is_none_or(|e| e > now) && !f.is_mention_restricted
        });
        if !usable {
            return Err(ShareLinkFailure::NotFound);
        }
    } else if r.folder.is_none() {
        return Err(ShareLinkFailure::NotFound);
    }
    if link.revoked_at.is_some() {
        return Err(ShareLinkFailure::Revoked);
    }
    if link.expires_at.is_some_and(|e| e <= now) {
        return Err(ShareLinkFailure::Expired);
    }
    let downloads_used = link.kind == ShareLinkKind::File
        && link.allow_download
        && link.max_downloads.is_some_and(|max| link.download_count >= max);
    let uploads_used =
        link.kind == ShareLinkKind::Request && link.max_uploads.is_some_and(|max| link.upload_count >= max);
    if downloads_used || uploads_used {
        return Err(ShareLinkFailure::Exhausted);
    }
    Ok(r)
}

/// Resolve a token plus whether this browser may use it right now (`getShareAccess`).
pub async fn share_access(
    db: &PgPool,
    secret: &SecretString,
    token: &str,
    cookie_header: &str,
) -> AppResult<Result<ShareAccess, ShareLinkFailure>> {
    let resolved = match resolve_share_link(db, token).await? {
        Ok(resolved) => resolved,
        Err(failure) => return Ok(Err(failure)),
    };
    let link = &resolved.link;
    let granted = !is_gated(link) || has_grant(link, cookie_header, secret);
    if !granted && link.max_views.is_some_and(|max| link.view_count >= max) {
        return Ok(Err(ShareLinkFailure::Exhausted));
    }
    Ok(Ok(ShareAccess { resolved, granted }))
}

/// Atomically count one open against `maxViews`; `false` when none are left
/// (`consumeShareView`).
pub async fn consume_share_view(db: &PgPool, link: &ShareLink) -> AppResult<bool> {
    let done = sqlx::query!(
        r#"UPDATE share_link SET "viewCount" = "viewCount" + 1, "lastAccessAt" = $3
        WHERE id = $1 AND "revokedAt" IS NULL AND ($2::int IS NULL OR "viewCount" < $2)"#,
        link.id,
        link.max_views,
        now()
    )
    .execute(db)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Atomically count one download, honouring the cap under concurrency
/// (`consumeShareDownload`).
pub async fn consume_share_download(db: &PgPool, link: &ShareLink) -> AppResult<bool> {
    let done = sqlx::query!(
        r#"UPDATE share_link SET "downloadCount" = "downloadCount" + 1, "lastAccessAt" = $3
        WHERE id = $1 AND "revokedAt" IS NULL AND ($2::int IS NULL OR "downloadCount" < $2)"#,
        link.id,
        link.max_downloads,
        now()
    )
    .execute(db)
    .await?;
    Ok(done.rows_affected() == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(crate) fn link(kind: ShareLinkKind) -> ShareLink {
        ShareLink {
            id: "l1".into(),
            kind,
            file_id: None,
            folder_id: None,
            token: "t".into(),
            token_nonce: None,
            label: None,
            created_by_id: None,
            expires_at: None,
            password_hash: None,
            max_downloads: None,
            download_count: 0,
            max_views: None,
            view_count: 0,
            allow_download: true,
            recipient_email: None,
            require_otp: false,
            max_upload_bytes: None,
            allowed_extensions: None,
            max_uploads: None,
            upload_count: 0,
            revoked_at: None,
            last_access_at: None,
            created_at: now(),
        }
    }

    fn folder_link(edit: impl FnOnce(&mut ShareLink)) -> ResolvedLink {
        let mut l = link(ShareLinkKind::Folder);
        edit(&mut l);
        ResolvedLink {
            link: l,
            file: None,
            folder: Some(LinkFolder {
                id: "f".into(),
                path: "/a".into(),
                name: "a".into(),
            }),
            created_by: None,
        }
    }

    #[test]
    fn state_rules_follow_resolve_share_link() {
        let t = now();
        let past = t - chrono::Duration::seconds(1);
        assert!(check_state(folder_link(|_| {}), t).is_ok());
        assert_eq!(
            check_state(folder_link(|l| l.revoked_at = Some(past)), t).err(),
            Some(ShareLinkFailure::Revoked)
        );
        assert_eq!(
            check_state(folder_link(|l| l.expires_at = Some(past)), t).err(),
            Some(ShareLinkFailure::Expired)
        );
        let mut no_folder = folder_link(|_| {});
        no_folder.folder = None;
        assert_eq!(check_state(no_folder, t).err(), Some(ShareLinkFailure::NotFound));
        let request = folder_link(|l| {
            l.kind = ShareLinkKind::Request;
            l.max_uploads = Some(2);
            l.upload_count = 2;
        });
        assert_eq!(check_state(request, t).err(), Some(ShareLinkFailure::Exhausted));
        let file_without_row = ResolvedLink {
            link: link(ShareLinkKind::File),
            file: None,
            folder: None,
            created_by: None,
        };
        assert_eq!(
            check_state(file_without_row, t).err(),
            Some(ShareLinkFailure::NotFound)
        );
    }

    #[test]
    fn gates_and_grants() {
        let secret = SecretString::from("anticloud-rust-fixture-secret-0123456789abcdef".to_owned());
        let mut l = link(ShareLinkKind::File);
        assert!(!is_gated(&l));
        l.max_views = Some(1);
        assert!(is_gated(&l));
        let later = chrono::Utc::now().timestamp() + 60;
        let value = grant_cookie_value(&l.id, &l.token, None, later, &secret);
        assert!(has_grant(&l, &format!("x=1; ac_share_l1={value}"), &secret));
        assert!(!has_grant(&l, "ac_share_l1=forged", &secret));
        let past = grant_cookie_value(&l.id, &l.token, None, later - 120, &secret);
        assert!(
            !has_grant(&l, &format!("ac_share_l1={past}"), &secret),
            "runs out"
        );
        let signature = past.split_once('.').unwrap().1;
        assert!(
            !has_grant(&l, &format!("ac_share_l1={later}.{signature}"), &secret),
            "the end is signed"
        );
        l.password_hash = Some("scrypt:a:b".into());
        assert!(
            !has_grant(&l, &format!("ac_share_l1={value}"), &secret),
            "re-passwording revokes"
        );
        assert_eq!(link_url_token(&link(ShareLinkKind::File), &secret), "t");
    }
}
