//! Public share-link flows, no session (`openShareLink` / `sendShareOtp` in
//! `actions/share-links.ts`, the `/s/[token]` page data, `/api/s/[token]` and its `/zip`).
//!
//! The URL token is the credential. Every request re-checks revocation, expiry, caps, the
//! browser's grant (gated links) and the target's live state.

use ::redis::AsyncCommands as _;
use aws_sdk_s3::primitives::ByteStream;
use secrecy::SecretString;
use serde::Serialize;
use serde_json::json;

use super::activity::{AccessRecord, record_share_access};
use super::folder_links::{
    FolderLinkListing, MAX_ZIP_FILES, find_folder_link_file, iso, list_folder_link_dir, relative_dir,
    resolve_link_dir, zip_candidates,
};
use super::resolve::{
    GRANT_COOKIE_MAX_AGE, MAX_TOKEN_LEN, ResolvedLink, ShareAccess, ShareLinkFailure, consume_share_download,
    consume_share_view, is_gated, share_access,
};
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::crypto::{
    constant_time_eq, grant_cookie_name, grant_cookie_value, hash_share_token, otp_hash, verify_password,
};
use crate::ctx::Ctx;
use crate::email::{EmailConfig, Mailer, send_email, share_otp_email};
use crate::error::{AppError, AppResult};
use crate::model::{File, ShareAccessEvent, ShareLinkKind};
use crate::rate_limit::{RateLimit, check_rate_limit, is_throttled, record_failure};
use crate::scan::{ScanPolicy, ScannedContent, assert_servable, scan_block};
use crate::storage::ByteRange;
use crate::zip::{ZipEntrySource, ZipStream, stream_objects};

/// Validity of an emailed code, and of its tries counter.
const OTP_TTL_SECONDS: u64 = 10 * 60;
/// Wrong codes allowed per issued code.
const OTP_MAX_TRIES: i64 = 5;
/// Per-file cap of request links without their own limit (`MAX_REQUEST_UPLOAD_BYTES`).
pub const MAX_REQUEST_UPLOAD_BYTES: i64 = 2 * 1024 * 1024 * 1024;

const OPEN_LIMIT: RateLimit = RateLimit {
    max: 10,
    window_seconds: 300,
};
const UNLOCK_FAIL_LIMIT: RateLimit = RateLimit {
    max: 30,
    window_seconds: 15 * 60,
};
const OTP_FAIL_LIMIT: RateLimit = RateLimit {
    max: 15,
    window_seconds: 60 * 60,
};
const OTP_PER_CLIENT: RateLimit = RateLimit {
    max: 3,
    window_seconds: 600,
};
const OTP_PER_LINK: RateLimit = RateLimit {
    max: 6,
    window_seconds: 3600,
};
const ZIP_LIMIT: RateLimit = RateLimit {
    max: 5,
    window_seconds: 600,
};

const TOO_MANY_ATTEMPTS: &str = "Too many attempts. Try again in a few minutes.";
const UNAVAILABLE: &str = "This link is no longer available.";

/// The visitor: address, browser and cookies, for gates and the access log.
#[derive(Debug, Clone, Copy)]
pub struct Visitor<'a> {
    /// Trusted client address (`ClientIp`).
    pub ip: &'a str,
    /// Raw `User-Agent`.
    pub user_agent: Option<&'a str>,
    /// Raw `Cookie` header (`""` when absent).
    pub cookies: &'a str,
}

/// `jane.doe@example.com` → `j•••e@example.com` (`maskEmail`).
#[must_use]
pub fn mask_email(email: &str) -> String {
    let mut parts = email.split('@');
    let user = parts.next().unwrap_or_default();
    let Some(domain) = parts.next() else {
        return "•••".to_owned();
    };
    let units: Vec<u16> = user.encode_utf16().collect();
    let first = String::from_utf16_lossy(units.get(..1).unwrap_or_default());
    let shown = if units.len() <= 2 {
        format!("{first}•••")
    } else {
        let last = String::from_utf16_lossy(&units[units.len() - 1..]);
        format!("{first}•••{last}")
    };
    format!("{shown}@{domain}")
}

/// How a shared file can be shown in the browser (`previewKind` of `lib/share-links.ts`).
#[must_use]
pub fn share_preview_kind(mime_type: &str) -> Option<&'static str> {
    let t = mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase();
    if [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "image/avif",
        "image/bmp",
    ]
    .contains(&t.as_str())
    {
        return Some("image");
    }
    if t.starts_with("video/") {
        return Some("video");
    }
    if t.starts_with("audio/") {
        return Some("audio");
    }
    if t == "application/pdf" {
        return Some("pdf");
    }
    if t.starts_with("text/")
        || [
            "application/json",
            "application/xml",
            "application/x-yaml",
            "application/yaml",
        ]
        .contains(&t.as_str())
    {
        return Some("text");
    }
    None
}

/// The configured origin the request arrived on, so links handed out work from the address
/// the user is on; unknown hosts fall back to the first origin (`getRequestOrigin`). The Host
/// header is never echoed back unvalidated.
#[must_use]
pub fn origin_for_host(origins: &[String], host: Option<&str>) -> String {
    let host = host
        .and_then(|h| h.split(',').next())
        .map(|h| h.trim().to_lowercase());
    host.and_then(|host| {
        origins
            .iter()
            .find(|o| url::Url::parse(o).is_ok_and(|u| host_of(&u) == host))
    })
    .or_else(|| origins.first())
    .cloned()
    .unwrap_or_default()
}

/// `URL.host`: hostname plus a non-default port.
fn host_of(url: &url::Url) -> String {
    let host = url.host_str().unwrap_or_default();
    url.port()
        .map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
}

fn otp_key(link_id: &str) -> String {
    format!("share:otp:{link_id}")
}

/// New 6-digit code for a link, replacing any pending one (`issueShareOtp`).
pub async fn issue_share_otp(ctx: &Ctx, link_id: &str) -> AppResult<String> {
    let code = format!("{:06}", rand::random_range(0..1_000_000_u32));
    let key = otp_key(link_id);
    let () = ::redis::pipe()
        .atomic()
        .set_ex(&key, otp_hash(link_id, &code), OTP_TTL_SECONDS)
        .ignore()
        .del(format!("{key}:tries"))
        .ignore()
        .query_async(&mut ctx.redis.conn())
        .await
        .map_err(AppError::internal)?;
    Ok(code)
}

/// Result of checking an emailed code (`verifyShareOtp`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OtpCheck {
    /// Correct; the code is consumed.
    Ok,
    /// Wrong code.
    Invalid,
    /// No pending code.
    Expired,
    /// Too many wrong tries; the code is dropped.
    Locked,
}

/// Check (and on success consume) a link's pending code (`verifyShareOtp`).
pub async fn verify_share_otp(ctx: &Ctx, link_id: &str, code: &str) -> AppResult<OtpCheck> {
    let key = otp_key(link_id);
    let tries_key = format!("{key}:tries");
    let mut conn = ctx.redis.conn();
    let stored: Option<String> = conn.get(&key).await.map_err(AppError::internal)?;
    let Some(stored) = stored else {
        return Ok(OtpCheck::Expired);
    };
    let tries: i64 = conn.incr(&tries_key, 1).await.map_err(AppError::internal)?;
    let ttl = i64::try_from(OTP_TTL_SECONDS).unwrap_or(i64::MAX);
    let _: bool = conn.expire(&tries_key, ttl).await.map_err(AppError::internal)?;
    if tries > OTP_MAX_TRIES {
        let _: i64 = conn.del(&key).await.map_err(AppError::internal)?;
        return Ok(OtpCheck::Locked);
    }
    if !constant_time_eq(otp_hash(link_id, code).as_bytes(), stored.as_bytes()) {
        return Ok(OtpCheck::Invalid);
    }
    // Whoever deletes the code consumed it; a concurrent submission of the same code did not.
    let consumed: i64 = conn.del(&key).await.map_err(AppError::internal)?;
    let _: i64 = conn.del(&tries_key).await.map_err(AppError::internal)?;
    Ok(if consumed == 1 {
        OtpCheck::Ok
    } else {
        OtpCheck::Expired
    })
}

/// The grant cookie to set after a successful open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantCookie {
    /// `ac_share_<linkId>`.
    pub name: String,
    /// HMAC value.
    pub value: String,
    /// Seconds (12 hours).
    pub max_age: u64,
    /// Only when the request arrived on an HTTPS origin.
    pub secure: bool,
}

/// `{ ok, message }` answer of the public actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PublicResult {
    /// Whether it worked.
    pub ok: bool,
    /// Why not (or what happened); omitted when `ok` needs no explanation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl PublicResult {
    fn ok() -> Self {
        Self {
            ok: true,
            message: None,
        }
    }

    fn fail(message: &str) -> Self {
        Self {
            ok: false,
            message: Some(message.to_owned()),
        }
    }
}

/// `openShareLink` outcome: the answer plus the cookie to set on success.
#[derive(Debug, Clone)]
pub struct OpenOutcome {
    /// `{ ok, message }`.
    pub result: PublicResult,
    /// Set this cookie when present.
    pub grant: Option<GrantCookie>,
}

impl From<PublicResult> for OpenOutcome {
    fn from(result: PublicResult) -> Self {
        Self { result, grant: None }
    }
}

/// Credentials offered to open a gated link (`openSchema`).
#[derive(Debug, Clone, Default)]
pub struct OpenInput {
    /// The URL token.
    pub token: String,
    /// Password, if the link has one.
    pub password: Option<String>,
    /// Emailed 6-digit code, if required.
    pub code: Option<String>,
}

impl OpenInput {
    fn is_valid(&self) -> bool {
        let token_len = self.token.encode_utf16().count();
        (1..=MAX_TOKEN_LEN).contains(&token_len)
            && self
                .password
                .as_ref()
                .is_none_or(|p| p.encode_utf16().count() <= 128)
            && self
                .code
                .as_ref()
                .is_none_or(|c| c.len() == 6 && c.bytes().all(|b| b.is_ascii_digit()))
    }
}

fn link_target(resolved: &ResolvedLink) -> (AuditTarget, Option<&str>) {
    let link = &resolved.link;
    if link.file_id.is_some() {
        (AuditTarget::File, link.file_id.as_deref())
    } else {
        (AuditTarget::Folder, None)
    }
}

async fn audit_public(
    ctx: &Ctx,
    action: AuditAction,
    ip: &str,
    target: AuditTarget,
    target_id: Option<&str>,
    link_id: &str,
) {
    let entry = AuditEntry {
        actor_id: None,
        action,
        target: Some(target),
        target_id,
        ip: Some(ip),
        metadata: Some(json!({ "linkId": link_id })),
    };
    record(&ctx.db, entry).await;
}

/// The emailed-code gate of `openShareLink`: `Some(message)` refuses.
async fn otp_gate(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    resolved: &ResolvedLink,
    code: Option<&str>,
) -> AppResult<Option<&'static str>> {
    let link = &resolved.link;
    let Some(code) = code else {
        return Ok(Some("Enter the code sent to your email."));
    };
    // Each new code resets its own 5 tries; this caps wrong codes per link across every code
    // issued, so requesting fresh codes buys no extra guesses.
    let otp_fail_key = format!("share-otp-fail:{}", link.id);
    if is_throttled(&ctx.redis, &otp_fail_key, OTP_FAIL_LIMIT).await? {
        return Ok(Some("Too many wrong codes. Try again later."));
    }
    let check = verify_share_otp(ctx, &link.id, code).await?;
    if matches!(check, OtpCheck::Invalid | OtpCheck::Locked) {
        record_failure(&ctx.redis, &otp_fail_key, OTP_FAIL_LIMIT.window_seconds).await?;
        let (target, _) = link_target(resolved);
        let target_id = link
            .file_id
            .as_deref()
            .or(resolved.folder.as_ref().map(|f| f.path.as_str()));
        audit_public(
            ctx,
            AuditAction::ShareLinkOtpFailed,
            visitor.ip,
            target,
            target_id,
            &link.id,
        )
        .await;
    }
    Ok(match check {
        OtpCheck::Ok => None,
        OtpCheck::Invalid => Some("That code is not correct."),
        OtpCheck::Locked => Some("Too many wrong codes. Request a new one."),
        OtpCheck::Expired => Some("The code has expired. Request a new one."),
    })
}

/// Open a gated link (password and/or emailed code and/or view cap) in this browser
/// (`openShareLink`): verifies every gate, consumes one view and hands out the grant cookie.
/// Rate-limited per link and client, and per link across clients for wrong passwords.
pub async fn open_share_link(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    origin: &str,
    input: OpenInput,
) -> AppResult<OpenOutcome> {
    if !input.is_valid() {
        return Ok(PublicResult::fail("Invalid request.").into());
    }
    let limit_key = format!("share-open:{}:{}", hash_share_token(&input.token), visitor.ip);
    if !check_rate_limit(&ctx.redis, &limit_key, OPEN_LIMIT)
        .await?
        .allowed
    {
        return Ok(PublicResult::fail(TOO_MANY_ATTEMPTS).into());
    }
    let secret = &ctx.config.better_auth_secret;
    let Ok(access) = share_access(&ctx.db, secret, &input.token, visitor.cookies).await? else {
        return Ok(PublicResult::fail(UNAVAILABLE).into());
    };
    if access.granted {
        return Ok(PublicResult::ok().into());
    }
    let resolved = access.resolved;
    let link = &resolved.link;

    if let Some(password_hash) = &link.password_hash {
        let fail_key = format!("share-unlock-fail:{}", link.id);
        if is_throttled(&ctx.redis, &fail_key, UNLOCK_FAIL_LIMIT).await? {
            return Ok(PublicResult::fail(TOO_MANY_ATTEMPTS).into());
        }
        let matches = match &input.password {
            Some(p) => verify_password(SecretString::from(p.clone()), password_hash.clone()).await?,
            None => false,
        };
        if !matches {
            record_failure(&ctx.redis, &fail_key, UNLOCK_FAIL_LIMIT.window_seconds).await?;
            let (target, target_id) = link_target(&resolved);
            audit_public(
                ctx,
                AuditAction::ShareLinkUnlockFailed,
                visitor.ip,
                target,
                target_id,
                &link.id,
            )
            .await;
            return Ok(PublicResult::fail("Incorrect password.").into());
        }
    }

    if link.require_otp
        && let Some(message) = otp_gate(ctx, visitor, &resolved, input.code.as_deref()).await?
    {
        return Ok(PublicResult::fail(message).into());
    }

    if !consume_share_view(&ctx.db, link).await? {
        return Ok(PublicResult::fail("This link has been opened the maximum number of times.").into());
    }
    let grant = GrantCookie {
        name: grant_cookie_name(&link.id),
        value: grant_cookie_value(
            &link.id,
            &link.token,
            link.password_hash.as_deref(),
            chrono::Utc::now().timestamp() + GRANT_COOKIE_MAX_AGE.cast_signed(),
            secret,
        ),
        max_age: GRANT_COOKIE_MAX_AGE,
        secure: origin.starts_with("https://"),
    };
    let record = AccessRecord {
        event: ShareAccessEvent::View,
        detail: None,
        count_view: false,
        ip: visitor.ip,
        user_agent: visitor.user_agent,
    };
    record_share_access(&ctx.db, &ctx.redis, &resolved, record).await;
    Ok(OpenOutcome {
        result: PublicResult::ok(),
        grant: Some(grant),
    })
}

/// Email a one-time code to the recipient of an OTP-protected link (`sendShareOtp`). The code
/// only ever goes to the address the owner chose; sending is limited per link and per client.
pub async fn send_share_otp(ctx: &Ctx, visitor: Visitor<'_>, token: &str) -> AppResult<PublicResult> {
    let token_len = token.encode_utf16().count();
    if !(1..=MAX_TOKEN_LEN).contains(&token_len) {
        return Ok(PublicResult::fail("Invalid request."));
    }
    let secret = &ctx.config.better_auth_secret;
    let access = share_access(&ctx.db, secret, token, visitor.cookies).await?;
    let Ok(ShareAccess { resolved, .. }) = access else {
        return Ok(PublicResult::fail(UNAVAILABLE));
    };
    let link = &resolved.link;
    let Some(recipient) = link.recipient_email.as_deref().filter(|_| link.require_otp) else {
        return Ok(PublicResult::fail(UNAVAILABLE));
    };
    let per_client = check_rate_limit(
        &ctx.redis,
        &format!("share-otp:{}:{}", link.id, visitor.ip),
        OTP_PER_CLIENT,
    )
    .await?;
    let per_link = check_rate_limit(&ctx.redis, &format!("share-otp:{}", link.id), OTP_PER_LINK).await?;
    if !per_client.allowed || !per_link.allowed {
        return Ok(PublicResult::fail("Too many codes requested. Try again later."));
    }

    let code = issue_share_otp(ctx, &link.id).await?;
    let name = if link.kind == ShareLinkKind::File {
        resolved
            .file
            .as_ref()
            .map_or("a file", |f| f.display_name.as_str())
    } else {
        resolved.folder.as_ref().map_or("a folder", |f| f.name.as_str())
    };
    let config = &ctx.config;
    let sent = async {
        let email = EmailConfig::from_settings(
            config.email_from.clone(),
            config.resend_api_key.clone(),
            config.smtp_url.clone(),
        );
        let mailer = email.map(Mailer::new).transpose()?;
        let content = share_otp_email(&code, name)?;
        send_email(mailer.as_ref(), &content.to(recipient, None)).await
    }
    .await;
    if sent.is_err() {
        return Ok(PublicResult::fail("The code could not be sent. Try again later."));
    }
    Ok(PublicResult {
        ok: true,
        message: Some(format!("We sent a 6-digit code to {}.", mask_email(recipient))),
    })
}

/// The gate a visitor must pass before seeing a link's content (`ShareGate` props).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareGateInfo {
    /// File or folder name shown above the gate.
    pub title: String,
    /// Creator's name.
    pub shared_by: Option<String>,
    /// A password is required.
    pub needs_password: bool,
    /// Masked address the code goes to, when a code is required.
    pub otp_email: Option<String>,
    /// Opens left under a view cap.
    pub opens_left: Option<i32>,
}

/// A file as the public viewer shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublicFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes, decimal string.
    pub size: String,
    /// `image`, `video`, `audio`, `pdf`, `text`, or `None` when it cannot be previewed or is
    /// blocked by the antivirus gate.
    pub preview_kind: Option<&'static str>,
    /// The antivirus gate refuses the bytes.
    pub blocked: bool,
    /// `?dir=` of the folder holding it (folder links), `""` for the link's root.
    pub dir: Option<String>,
}

/// What a granted visitor sees (`SharedContent`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareContentView {
    /// Link kind.
    pub kind: ShareLinkKind,
    /// Manager-chosen label.
    pub label: Option<String>,
    /// Creator's name.
    pub shared_by: Option<String>,
    /// Link expiry, ISO 8601.
    pub expires_at: Option<String>,
    /// Downloads allowed (the link setting: a FOLDER link with `downloadsLeft` 0 still says
    /// `true`, and the page withholds the download buttons itself).
    pub allow_download: bool,
    /// Downloads left under a cap.
    pub downloads_left: Option<i32>,
    /// FILE link, or the `?file=` of a FOLDER link.
    pub file: Option<PublicFile>,
    /// Folder name of FOLDER and REQUEST links.
    pub folder_name: Option<String>,
    /// `?dir=` being listed (FOLDER links).
    pub dir: Option<String>,
    /// Directory listing (FOLDER links without `?file=`).
    pub listing: Option<FolderLinkListing>,
    /// The requested `?dir=`/`?file=` is not part of the link.
    pub missing: bool,
    /// Largest accepted upload in bytes (REQUEST links).
    pub max_upload_bytes: Option<String>,
    /// Accepted extensions (REQUEST links; empty = any).
    pub allowed_extensions: Vec<String>,
    /// Uploads left under a cap (REQUEST links).
    pub uploads_left: Option<i32>,
}

/// Data of the `/s/<token>` landing page (`GET /api/v1/public/share/{token}`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublicShareView {
    /// Why the link cannot be used, or `None` when it can.
    pub unavailable: Option<ShareLinkFailure>,
    /// The visitor must pass this gate first.
    pub gate: Option<ShareGateInfo>,
    /// The content, once granted.
    pub content: Option<ShareContentView>,
}

/// Which part of a folder link the landing page asks for.
#[derive(Debug, Clone, Copy, Default)]
pub struct PageQuery<'a> {
    /// `?dir=`.
    pub dir: Option<&'a str>,
    /// `?file=`.
    pub file: Option<&'a str>,
}

fn public_file(ctx: &Ctx, file: &File, dir: Option<String>) -> PublicFile {
    let blocked = scan_block(
        ScanPolicy::from(ctx.config.as_ref()),
        ScannedContent::from(file),
        None,
    )
    .is_some();
    PublicFile {
        id: file.id.clone(),
        display_name: file.display_name.clone(),
        mime_type: file.mime_type.clone(),
        size: file.size.to_string(),
        preview_kind: if blocked {
            None
        } else {
            share_preview_kind(&file.mime_type)
        },
        blocked,
        dir,
    }
}

/// Landing-page data for a token (`SharedLinkPage`): the failure, the gate, or the content.
/// Like the TS page, an ungated visit counts as a view, and opening a file of a folder link
/// is logged with its name.
pub async fn public_share_view(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    token: &str,
    query: PageQuery<'_>,
) -> AppResult<PublicShareView> {
    let secret = &ctx.config.better_auth_secret;
    let access = match share_access(&ctx.db, secret, token, visitor.cookies).await? {
        Ok(access) => access,
        Err(failure) => {
            return Ok(PublicShareView {
                unavailable: Some(failure),
                gate: None,
                content: None,
            });
        }
    };
    let resolved = access.resolved;
    let link = &resolved.link;
    if !access.granted {
        let gate = ShareGateInfo {
            title: if link.kind == ShareLinkKind::File {
                resolved
                    .file
                    .as_ref()
                    .map_or("Shared file", |f| f.display_name.as_str())
            } else {
                resolved
                    .folder
                    .as_ref()
                    .map_or("Shared folder", |f| f.name.as_str())
            }
            .to_owned(),
            shared_by: resolved.created_by.as_ref().map(|c| c.name.clone()),
            needs_password: link.password_hash.is_some(),
            otp_email: link
                .recipient_email
                .as_deref()
                .filter(|_| link.require_otp)
                .map(mask_email),
            opens_left: link.max_views.map(|max| max - link.view_count),
        };
        return Ok(PublicShareView {
            unavailable: None,
            gate: Some(gate),
            content: None,
        });
    }
    if !is_gated(link) {
        let view = AccessRecord {
            event: ShareAccessEvent::View,
            detail: None,
            count_view: true,
            ip: visitor.ip,
            user_agent: visitor.user_agent,
        };
        record_share_access(&ctx.db, &ctx.redis, &resolved, view).await;
    }
    let content = content_view(ctx, visitor, &resolved, query).await?;
    Ok(PublicShareView {
        unavailable: None,
        gate: None,
        content: Some(content),
    })
}

async fn content_view(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    resolved: &ResolvedLink,
    query: PageQuery<'_>,
) -> AppResult<ShareContentView> {
    let link = &resolved.link;
    let downloads_left = link.max_downloads.map(|max| (max - link.download_count).max(0));
    let mut view = ShareContentView {
        kind: link.kind,
        label: link.label.clone(),
        shared_by: resolved.created_by.as_ref().map(|c| c.name.clone()),
        expires_at: link.expires_at.map(iso),
        allow_download: link.allow_download,
        downloads_left,
        file: None,
        folder_name: resolved.folder.as_ref().map(|f| f.name.clone()),
        dir: None,
        listing: None,
        missing: false,
        max_upload_bytes: None,
        allowed_extensions: Vec::new(),
        uploads_left: None,
    };
    match (link.kind, &resolved.folder, &resolved.file) {
        (ShareLinkKind::File, _, Some(file)) => view.file = Some(public_file(ctx, file, None)),
        (ShareLinkKind::Folder, Some(folder), _) => {
            if let Some(file_id) = query.file {
                match find_folder_link_file(&ctx.db, &folder.path, file_id).await? {
                    Some(file) => {
                        let opened = AccessRecord {
                            event: ShareAccessEvent::View,
                            detail: Some(&file.display_name),
                            count_view: false,
                            ip: visitor.ip,
                            user_agent: visitor.user_agent,
                        };
                        record_share_access(&ctx.db, &ctx.redis, resolved, opened).await;
                        let dir = relative_dir(&folder.path, &file.folder_path);
                        view.file = Some(public_file(ctx, &file, Some(dir)));
                    }
                    None => view.missing = true,
                }
            } else if let Some(abs) = resolve_link_dir(&folder.path, query.dir) {
                let policy = ScanPolicy::from(ctx.config.as_ref());
                view.listing = Some(list_folder_link_dir(&ctx.db, policy, &folder.path, &abs).await?);
                view.dir = Some(relative_dir(&folder.path, &abs));
            } else {
                view.missing = true;
            }
        }
        (ShareLinkKind::Request, Some(_), _) => {
            view.max_upload_bytes = Some(
                link.max_upload_bytes
                    .unwrap_or(MAX_REQUEST_UPLOAD_BYTES)
                    .to_string(),
            );
            view.allowed_extensions = link.allowed_extensions.clone().unwrap_or_default();
            view.uploads_left = link.max_uploads.map(|max| max - link.upload_count);
        }
        _ => view.missing = true,
    }
    Ok(view)
}

/// Why share content is refused, mapped to the bare statuses of the TS routes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// `404`: unknown token, or the target is not part of the link.
    NotFound,
    /// `410`: revoked, expired or used up.
    Gone,
    /// `401`: gated and this browser has no grant.
    Unauthorized,
    /// `403`: a view-only link.
    Forbidden,
    /// `415`: preview asked for a type browsers cannot show.
    Unsupported,
    /// `429` with `Retry-After` seconds.
    RateLimited(u64),
}

impl Refusal {
    /// HTTP status of the refusal.
    #[must_use]
    pub const fn status(self) -> u16 {
        match self {
            Self::NotFound => 404,
            Self::Gone => 410,
            Self::Unauthorized => 401,
            Self::Forbidden => 403,
            Self::Unsupported => 415,
            Self::RateLimited(_) => 429,
        }
    }

    const fn from_failure(failure: ShareLinkFailure) -> Self {
        if matches!(failure, ShareLinkFailure::NotFound) {
            Self::NotFound
        } else {
            Self::Gone
        }
    }
}

/// Bytes of a shared file, ready to stream.
pub struct SharedBytes {
    /// The file served.
    pub file: File,
    /// Inline preview (`?preview=1`) rather than a download.
    pub preview: bool,
    /// First and last byte served, when a preview asked for a part (media players do).
    pub range: Option<(u64, u64)>,
    /// Object content.
    pub body: ByteStream,
}

async fn granted_access(ctx: &Ctx, token: &str, cookies: &str) -> AppResult<Result<ResolvedLink, Refusal>> {
    match share_access(&ctx.db, &ctx.config.better_auth_secret, token, cookies).await? {
        Err(failure) => Ok(Err(Refusal::from_failure(failure))),
        Ok(access) if !access.granted => Ok(Err(Refusal::Unauthorized)),
        Ok(access) => Ok(Ok(access.resolved)),
    }
}

/// The file behind a FILE link, or `?file=<id>` inside a FOLDER link (`GET /api/s/[token]`).
///
/// The antivirus gate runs before a download is counted, so a blocked attempt never uses up
/// `maxDownloads`; previews are not counted at all, only logged. `range` is the raw `Range` header; only
/// previews honour it, so a counted download is always the whole file.
pub async fn shared_file_bytes(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    token: &str,
    file_param: Option<&str>,
    preview: bool,
    range: Option<&str>,
) -> AppResult<Result<SharedBytes, Refusal>> {
    let resolved = match granted_access(ctx, token, visitor.cookies).await? {
        Ok(resolved) => resolved,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let link = &resolved.link;
    let file = match (link.kind, &resolved.folder, file_param) {
        (ShareLinkKind::File, _, _) => resolved.file.clone(),
        (ShareLinkKind::Folder, Some(folder), Some(id)) if id.encode_utf16().count() <= 64 => {
            find_folder_link_file(&ctx.db, &folder.path, id).await?
        }
        _ => None,
    };
    let Some(file) = file else {
        return Ok(Err(Refusal::NotFound));
    };
    assert_servable(
        ScanPolicy::from(ctx.config.as_ref()),
        ScannedContent::from(&file),
        None,
    )?;

    if preview {
        if share_preview_kind(&file.mime_type).is_none() {
            return Ok(Err(Refusal::Unsupported));
        }
    } else {
        if !link.allow_download {
            return Ok(Err(Refusal::Forbidden));
        }
        if !consume_share_download(&ctx.db, link).await? {
            return Ok(Err(Refusal::Gone));
        }
        let detail = (link.kind == ShareLinkKind::Folder).then_some(file.display_name.as_str());
        let download = AccessRecord {
            event: ShareAccessEvent::Download,
            detail,
            count_view: false,
            ip: visitor.ip,
            user_agent: visitor.user_agent,
        };
        record_share_access(&ctx.db, &ctx.redis, &resolved, download).await;
        audit_public(
            ctx,
            AuditAction::ShareLinkDownload,
            visitor.ip,
            AuditTarget::File,
            Some(&file.id),
            &link.id,
        )
        .await;
    }
    let size = u64::try_from(file.size).unwrap_or_default();
    let range = ByteRange::from_header(range.filter(|_| preview), size);
    let part = range.map(|(start, end)| ByteRange {
        start,
        end: Some(end),
    });
    let body = ctx.storage.get_stream(&file.object_key, part).await?;
    /* A folder's visitor reads files without leaving the listing: log the start of each preview
     * (repeats within minutes count once). A FILE link's visit is logged by its page. */
    if preview && link.kind == ShareLinkKind::Folder && range.is_none_or(|(start, _)| start == 0) {
        let opened = AccessRecord {
            event: ShareAccessEvent::View,
            detail: Some(&file.display_name),
            count_view: false,
            ip: visitor.ip,
            user_agent: visitor.user_agent,
        };
        record_share_access(&ctx.db, &ctx.redis, &resolved, opened).await;
    }
    Ok(Ok(SharedBytes {
        file,
        preview,
        range,
        body,
    }))
}

/// A folder (or subfolder) of a FOLDER link as one streamed ZIP.
pub struct SharedZip {
    /// Archive name without `.zip`.
    pub name: String,
    /// The archive bytes.
    pub body: ZipStream,
}

/// Stream a FOLDER link's folder or `?dir=` subfolder as one ZIP keeping the layout
/// (`GET /api/s/[token]/zip`). One download against `maxDownloads`, refused on view-only
/// links, rate-limited per client; entries the antivirus gate blocks are left out.
pub async fn shared_folder_zip(
    ctx: &Ctx,
    visitor: Visitor<'_>,
    token: &str,
    dir: Option<&str>,
) -> AppResult<Result<SharedZip, Refusal>> {
    let resolved = match granted_access(ctx, token, visitor.cookies).await? {
        Ok(resolved) => resolved,
        Err(refusal) => return Ok(Err(refusal)),
    };
    let link = &resolved.link;
    let Some(folder) = resolved
        .folder
        .as_ref()
        .filter(|_| link.kind == ShareLinkKind::Folder)
    else {
        return Ok(Err(Refusal::NotFound));
    };
    if !link.allow_download {
        return Ok(Err(Refusal::Forbidden));
    }
    let Some(abs) = resolve_link_dir(&folder.path, dir) else {
        return Ok(Err(Refusal::NotFound));
    };
    let limit = check_rate_limit(
        &ctx.redis,
        &format!("share-zip:{}:{}", link.id, visitor.ip),
        ZIP_LIMIT,
    )
    .await?;
    if !limit.allowed {
        return Ok(Err(Refusal::RateLimited(limit.reset_in)));
    }

    let files = zip_candidates(&ctx.db, &folder.path, &abs).await?;
    if files.is_empty() {
        return Ok(Err(Refusal::NotFound));
    }
    if files.len() > MAX_ZIP_FILES {
        return Err(AppError::bad_request(format!(
            "Folders over {MAX_ZIP_FILES} files cannot be zipped; open a subfolder instead."
        )));
    }
    let policy = ScanPolicy::from(ctx.config.as_ref());
    let servable: Vec<_> = files
        .into_iter()
        .filter(|f| {
            let content = ScannedContent {
                scan_status: f.scan_status,
                uploader_id: f.uploader_id.as_deref(),
            };
            scan_block(policy, content, None).is_none()
        })
        .collect();
    if servable.is_empty() {
        return Ok(Err(Refusal::NotFound));
    }
    if !consume_share_download(&ctx.db, link).await? {
        return Ok(Err(Refusal::Gone));
    }

    let name = if abs == folder.path {
        folder.name.clone()
    } else {
        abs.rsplit('/').next().unwrap_or_default().to_owned()
    };
    let detail = format!("{name}.zip ({} files)", servable.len());
    let download = AccessRecord {
        event: ShareAccessEvent::Download,
        detail: Some(&detail),
        count_view: false,
        ip: visitor.ip,
        user_agent: visitor.user_agent,
    };
    record_share_access(&ctx.db, &ctx.redis, &resolved, download).await;
    let entry = AuditEntry {
        actor_id: None,
        action: AuditAction::ShareLinkDownloadZip,
        target: Some(AuditTarget::Folder),
        target_id: Some(&abs),
        ip: Some(visitor.ip),
        metadata: Some(json!({ "linkId": link.id, "files": servable.len() })),
    };
    record(&ctx.db, entry).await;

    let entries = servable
        .into_iter()
        .map(|f| ZipEntrySource {
            dir: relative_dir(&abs, &f.folder_path),
            display_name: f.display_name,
            object_key: f.object_key,
        })
        .collect();
    Ok(Ok(SharedZip {
        name,
        body: stream_objects(ctx.storage.clone(), entries),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_like_typescript() {
        assert_eq!(mask_email("jane.doe@example.com"), "j•••e@example.com");
        assert_eq!(mask_email("ab@x.io"), "a•••@x.io");
        assert_eq!(mask_email("@x.io"), "•••@x.io");
        assert_eq!(mask_email("nobody"), "•••");
    }

    #[test]
    fn preview_kinds_match_typescript() {
        assert_eq!(share_preview_kind("image/PNG"), Some("image"));
        assert_eq!(share_preview_kind("image/svg+xml"), None);
        assert_eq!(share_preview_kind("video/mp4"), Some("video"));
        assert_eq!(share_preview_kind("application/pdf"), Some("pdf"));
        assert_eq!(share_preview_kind("text/plain; charset=utf-8"), Some("text"));
        assert_eq!(share_preview_kind("application/yaml"), Some("text"));
        assert_eq!(share_preview_kind("application/zip"), None);
    }

    #[test]
    fn request_origin_comes_from_the_allow_list() {
        let origins = vec![
            "http://10.0.0.5:3070".to_owned(),
            "https://cloud.example.com".to_owned(),
        ];
        assert_eq!(
            origin_for_host(&origins, Some("cloud.example.com")),
            "https://cloud.example.com"
        );
        assert_eq!(
            origin_for_host(&origins, Some("10.0.0.5:3070, proxy")),
            "http://10.0.0.5:3070"
        );
        assert_eq!(
            origin_for_host(&origins, Some("evil.test")),
            "http://10.0.0.5:3070"
        );
        assert_eq!(origin_for_host(&origins, None), "http://10.0.0.5:3070");
    }

    #[test]
    fn open_input_validates_like_open_schema() {
        let ok = OpenInput {
            token: "t".into(),
            password: Some("x".into()),
            code: Some("012345".into()),
        };
        assert!(ok.is_valid());
        assert!(
            !OpenInput {
                code: Some("12345".into()),
                ..ok.clone()
            }
            .is_valid()
        );
        assert!(
            !OpenInput {
                token: String::new(),
                ..ok.clone()
            }
            .is_valid()
        );
        assert!(
            !OpenInput {
                token: "t".repeat(129),
                ..ok
            }
            .is_valid()
        );
    }
}
