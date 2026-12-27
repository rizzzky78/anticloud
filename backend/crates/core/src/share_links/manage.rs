//! Link management for signed-in users (`actions/share-links.ts`): list, activity, create,
//! share by email, resend, update, regenerate and revoke.
//!
//! Inputs arrive as plain values; [`validate_controls`] and friends apply the zod schemas of
//! the TS action (same order, same messages, issues joined with `"; "`), so a client sees the
//! same `BAD_REQUEST` text from either stack.
#![allow(
    clippy::option_option,
    reason = "absent vs null is the TS `!== undefined` distinction: keep the field vs clear it"
)]

use chrono::{NaiveDateTime, Utc};
use secrecy::SecretString;
use serde::Serialize;
use serde_json::json;
use sqlx::{FromRow, PgPool, Postgres, QueryBuilder};

use super::folder_links::iso;
use super::resolve::share_url;
use crate::access::folders::folder_name;
use crate::access::{AccessUser, assert_write_access, folder_access, require};
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::config::Config;
use crate::crypto::{hash_password, mint_share_token};
use crate::ctx::Ctx;
use crate::email::{EmailConfig, Mailer, ShareEmailInput, send_email, share_link_email};
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::ids::new_cuid;
use crate::model::{Role, ShareAccessEvent, ShareLink, ShareLinkKind};
use crate::paths::folder_path_param;
use crate::rate_limit::{RateLimit, check_rate_limit};
use crate::session::AuthUser;

/// Active links allowed per file, or per folder and kind (`MAX_ACTIVE_LINKS_PER_TARGET`).
const MAX_ACTIVE_LINKS_PER_TARGET: i64 = 50;
const MB: i64 = 1024 * 1024;
/// Rows returned by a link listing.
const LIST_LIMIT: i64 = 200;
/// Rows returned by an activity listing.
const ACTIVITY_LIMIT: i64 = 100;
/// Recipients per share-by-email call (`MAX_RECIPIENTS`).
const MAX_RECIPIENTS: usize = 20;
/// Share emails per user and hour (`EMAILS_PER_HOUR`).
const EMAILS_PER_HOUR: RateLimit = RateLimit {
    max: 100,
    window_seconds: 3600,
};
/// Longest ISSUE text kept in a `BAD_REQUEST` message (`slice(0, 500)`).
const ISSUES_MAX_UTF16: usize = 500;

/// A share link as its managers see it (`ShareLinkItem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareLinkItem {
    /// Link id.
    pub id: String,
    /// What the link points at.
    pub kind: ShareLinkKind,
    /// The full share URL.
    pub url: String,
    /// Manager-chosen label.
    pub label: Option<String>,
    /// Folder of a FOLDER or REQUEST link.
    pub folder_path: Option<String>,
    /// Expiry, ISO 8601.
    pub expires_at: Option<String>,
    /// A password gate is set.
    pub has_password: bool,
    /// Downloads are allowed (otherwise view-only).
    pub allow_download: bool,
    /// Download cap.
    pub max_downloads: Option<i32>,
    /// Downloads so far.
    pub download_count: i32,
    /// Open cap.
    pub max_views: Option<i32>,
    /// Opens so far.
    pub view_count: i32,
    /// Recipient of an emailed link.
    pub recipient_email: Option<String>,
    /// Opening needs an emailed code.
    pub require_otp: bool,
    /// Per-file upload cap of a request link, bytes as a decimal string.
    pub max_upload_bytes: Option<String>,
    /// Extensions a request link accepts (empty = any).
    pub allowed_extensions: Vec<String>,
    /// Upload cap of a request link.
    pub max_uploads: Option<i32>,
    /// Uploads so far.
    pub upload_count: i32,
    /// Revocation time, ISO 8601.
    pub revoked_at: Option<String>,
    /// Last open or download, ISO 8601.
    pub last_access_at: Option<String>,
    /// Creation time, ISO 8601.
    pub created_at: String,
    /// Creator's display name.
    pub created_by: Option<String>,
}

/// One access-log row (`ShareActivityItem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareActivityItem {
    /// Row id.
    pub id: String,
    /// What happened.
    pub event: ShareAccessEvent,
    /// Coarse network (`/24` or `/48`).
    pub ip: Option<String>,
    /// Browser and OS.
    pub user_agent: Option<String>,
    /// File name for folder and request links.
    pub detail: Option<String>,
    /// When, ISO 8601.
    pub created_at: String,
}

/// `{ linkId }` answer of resend and revoke.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LinkIdResult {
    /// The link.
    pub link_id: String,
}

/// Outcome of share-by-email: addresses that got a link and those that did not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShareByEmailResult {
    /// Delivered.
    pub sent: Vec<String>,
    /// Not delivered (rate limit, link cap or delivery failure).
    pub failed: Vec<String>,
    /// Why, when a limit stopped them; `null` for a delivery failure.
    pub failed_reason: Option<String>,
}

/// Link controls as sent by the client. The outer `Option` is "field present", the inner one
/// a JSON `null`, because updates keep omitted fields.
#[derive(Debug, Clone, Default)]
pub struct ControlsInput {
    /// `label`.
    pub label: Option<String>,
    /// `expiresAt` (ISO datetime or null).
    pub expires_at: Option<Option<String>>,
    /// `password`; `""` clears it.
    pub password: Option<String>,
    /// `maxDownloads`.
    pub max_downloads: Option<Option<i64>>,
    /// `maxViews`.
    pub max_views: Option<Option<i64>>,
    /// `allowDownload`.
    pub allow_download: Option<bool>,
    /// `maxUploads` (request links).
    pub max_uploads: Option<Option<i64>>,
    /// `maxUploadMb` (request links).
    pub max_upload_mb: Option<Option<i64>>,
    /// `allowedExtensions` (request links).
    pub allowed_extensions: Option<Vec<String>>,
}

/// What a new link points at.
#[derive(Debug, Clone)]
pub enum CreateTarget {
    /// `{ kind: "FILE", fileId }`.
    File(String),
    /// `{ kind: "FOLDER", folderPath }`.
    Folder(String),
    /// `{ kind: "REQUEST", folderPath }`.
    Request(String),
}

/// `createShareLink` input.
#[derive(Debug, Clone)]
pub struct CreateLinkInput {
    /// Target.
    pub target: CreateTarget,
    /// Controls (fields that do not apply to the kind are ignored, as zod strips them).
    pub controls: ControlsInput,
}

/// `shareByEmail` input.
#[derive(Debug, Clone)]
pub struct ShareByEmailInput {
    /// The link to create for each recipient.
    pub link: CreateLinkInput,
    /// Recipient addresses.
    pub emails: Vec<String>,
    /// Optional personal message.
    pub message: Option<String>,
    /// Require an emailed code to open.
    pub require_otp: bool,
}

/// Which links to list.
#[derive(Debug, Clone)]
pub enum LinkScope {
    /// FILE links of a file.
    File(String),
    /// FOLDER or REQUEST links of a folder path.
    Folder {
        /// Folder path (validated like `folderPathSchema`).
        path: String,
        /// `FOLDER` or `REQUEST`.
        kind: ShareLinkKind,
    },
}

/// Validated controls; `None` = not given.
#[derive(Debug, Clone, Default)]
struct Controls {
    label: Option<Option<String>>,
    expires_at: Option<Option<NaiveDateTime>>,
    password: Option<Option<String>>,
    max_downloads: Option<Option<i32>>,
    max_views: Option<Option<i32>>,
    allow_download: Option<bool>,
    max_uploads: Option<Option<i32>>,
    max_upload_bytes: Option<Option<i64>>,
    allowed_extensions: Option<Vec<String>>,
}

/// Collected validation issues, rendered like `toApiError` renders a `ZodError`.
#[derive(Default)]
pub(crate) struct Issues(Vec<String>);

impl Issues {
    pub(crate) fn push(&mut self, message: impl Into<String>) {
        self.0.push(message.into());
    }

    pub(crate) fn finish(self) -> AppResult<()> {
        if self.0.is_empty() {
            return Ok(());
        }
        let joined = self.0.join("; ");
        let message: String = super::activity::truncate_utf16(&joined, ISSUES_MAX_UTF16);
        Err(AppError::bad_request(message))
    }
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

fn too_big_string(max: usize) -> String {
    format!("Too big: expected string to have <={max} characters")
}

fn is_control(c: char) -> bool {
    c <= '\u{1f}' || c == '\u{7f}'
}

/// JS `String.prototype.trim` whitespace.
fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// `z.number().int().min(min).max(max)` on an already-integer value.
fn check_count(issues: &mut Issues, value: Option<Option<i64>>, min: i64, max: i64) -> Option<Option<i32>> {
    let value = value?;
    let Some(n) = value else {
        return Some(None);
    };
    if n < min {
        issues.push(format!("Too small: expected number to be >={min}"));
        return None;
    }
    if n > max {
        issues.push(format!("Too big: expected number to be <={max}"));
        return None;
    }
    Some(Some(i32::try_from(n).unwrap_or(i32::MAX)))
}

/// `z.iso.datetime()` (UTC `Z` form) plus "Expiry must be in the future".
fn check_expiry(issues: &mut Issues, value: Option<Option<String>>) -> Option<Option<NaiveDateTime>> {
    let value = value?;
    let Some(raw) = value else {
        return Some(None);
    };
    let parsed = ["%Y-%m-%dT%H:%M:%S%.fZ", "%Y-%m-%dT%H:%MZ"]
        .iter()
        .find_map(|fmt| NaiveDateTime::parse_from_str(&raw, fmt).ok());
    let Some(at) = parsed else {
        issues.push("Invalid ISO datetime");
        return None;
    };
    if at <= Utc::now().naive_utc() {
        issues.push("Expiry must be in the future");
        return None;
    }
    Some(Some(at))
}

/// `extensionsInput`: at most 30, normalised (`.PDF` → `pdf`), de-duplicated, 1–10 alphanumerics.
fn check_extensions(issues: &mut Issues, value: Option<Vec<String>>) -> Option<Vec<String>> {
    let list = value?;
    if list.len() > 30 {
        issues.push("Too big: expected array to have <=30 items");
        return None;
    }
    let mut out: Vec<String> = Vec::new();
    for raw in &list {
        let e = js_trim(raw).to_lowercase();
        let e = e.trim_start_matches('.').to_owned();
        if !e.is_empty() && !out.contains(&e) {
            out.push(e);
        }
    }
    if !out.iter().all(|e| {
        (1..=10).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    }) {
        issues.push("File types must be extensions like pdf or jpg");
        return None;
    }
    Some(out)
}

/// Apply the zod `linkControls` / `requestControls` (or the update schema, which carries
/// both sets) to the raw input.
fn validate_controls(input: ControlsInput, link_fields: bool, request_fields: bool) -> (Controls, Issues) {
    let mut issues = Issues::default();
    let mut c = Controls::default();
    if let Some(label) = input.label {
        let trimmed = js_trim(&label);
        if utf16_len(trimmed) > 80 {
            issues.push(too_big_string(80));
        } else {
            let cleaned: String = trimmed.chars().filter(|ch| !is_control(*ch)).collect();
            c.label = Some((!cleaned.is_empty()).then_some(cleaned));
        }
    }
    c.expires_at = check_expiry(&mut issues, input.expires_at);
    if let Some(password) = input.password {
        if utf16_len(&password) > 128 {
            issues.push(too_big_string(128));
        } else if password.is_empty() {
            c.password = Some(None);
        } else if utf16_len(&password) < 4 {
            issues.push("Password must be at least 4 characters");
        } else {
            c.password = Some(Some(password));
        }
    }
    if link_fields {
        c.max_downloads = check_count(&mut issues, input.max_downloads, 1, 100_000);
        c.max_views = check_count(&mut issues, input.max_views, 1, 100_000);
        c.allow_download = input.allow_download;
    }
    if request_fields {
        c.max_uploads = check_count(&mut issues, input.max_uploads, 1, 100_000);
        c.max_upload_bytes =
            check_count(&mut issues, input.max_upload_mb, 1, 2048).map(|mb| mb.map(|mb| i64::from(mb) * MB));
        c.allowed_extensions = check_extensions(&mut issues, input.allowed_extensions);
    }
    (c, issues)
}

/// The zod `createSchema`: target id/path checks, then the kind's controls.
fn validate_create(input: CreateLinkInput) -> AppResult<(ValidTarget, Controls)> {
    let mut issues = Issues::default();
    let target = match input.target {
        CreateTarget::File(id) => {
            if id.is_empty() {
                issues.push("Too small: expected string to have >=1 characters");
            }
            ValidTarget::File(id)
        }
        CreateTarget::Folder(path) => folder_target(&mut issues, path, ShareLinkKind::Folder),
        CreateTarget::Request(path) => folder_target(&mut issues, path, ShareLinkKind::Request),
    };
    let is_request = matches!(target, ValidTarget::Folder(_, ShareLinkKind::Request));
    let (controls, control_issues) = validate_controls(input.controls, !is_request, is_request);
    issues.0.extend(control_issues.0);
    issues.finish()?;
    Ok((target, controls))
}

/// `folderPathSchema` on a folder or request target.
fn folder_target(issues: &mut Issues, path: String, kind: ShareLinkKind) -> ValidTarget {
    match folder_path_param(&path) {
        Ok(normalized) => ValidTarget::Folder(normalized, kind),
        Err(err) => {
            issues.push(err.message());
            ValidTarget::Folder(path, kind)
        }
    }
}

/// A validated link target.
enum ValidTarget {
    File(String),
    Folder(String, ShareLinkKind),
}

const fn access_user(user: &AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: user.id.as_str(),
        role: user.role,
    }
}

fn now() -> NaiveDateTime {
    Utc::now().naive_utc()
}

/// A link row with the names the item needs (`ITEM_INCLUDE`).
#[derive(FromRow)]
#[sqlx(rename_all = "camelCase")]
struct ItemRow {
    #[sqlx(flatten)]
    link: ShareLink,
    created_by_name: Option<String>,
    folder_path: Option<String>,
}

const ITEM_SELECT: &str = r#"SELECT l.*, u.name AS "createdByName", fo.path AS "folderPath"
    FROM share_link l
    LEFT JOIN "user" u ON u.id = l."createdById"
    LEFT JOIN folder fo ON fo.id = l."folderId" "#;

fn to_item(origin: &str, secret: &SecretString, row: ItemRow) -> ShareLinkItem {
    let l = row.link;
    ShareLinkItem {
        url: share_url(origin, &l, secret),
        id: l.id,
        kind: l.kind,
        label: l.label,
        folder_path: row.folder_path,
        expires_at: l.expires_at.map(iso),
        has_password: l.password_hash.is_some(),
        allow_download: l.allow_download,
        max_downloads: l.max_downloads,
        download_count: l.download_count,
        max_views: l.max_views,
        view_count: l.view_count,
        recipient_email: l.recipient_email,
        require_otp: l.require_otp,
        max_upload_bytes: l.max_upload_bytes.map(|b| b.to_string()),
        allowed_extensions: l.allowed_extensions.unwrap_or_default(),
        max_uploads: l.max_uploads,
        upload_count: l.upload_count,
        revoked_at: l.revoked_at.map(iso),
        last_access_at: l.last_access_at.map(iso),
        created_at: iso(l.created_at),
        created_by: row.created_by_name,
    }
}

async fn load_item_row(db: &PgPool, link_id: &str) -> AppResult<Option<ItemRow>> {
    let mut qb = QueryBuilder::<Postgres>::new(ITEM_SELECT);
    qb.push("WHERE l.id = ").push_bind(link_id);
    Ok(qb.build_query_as::<ItemRow>().fetch_optional(db).await?)
}

/// Throw unless `user` may manage this existing link (`assertLinkManager`).
async fn assert_link_manager(ctx: &Ctx, user: &AuthUser, row: &ItemRow) -> AppResult<()> {
    let link = &row.link;
    if link.kind == ShareLinkKind::File {
        let Some(file_id) = &link.file_id else {
            return Err(AppError::not_found("Link not found"));
        };
        require(&ctx.db, &ctx.redis, Some(access_user(user)), file_id, Role::Admin).await?;
        return Ok(());
    }
    let Some(path) = &row.folder_path else {
        return Err(AppError::not_found("Link not found"));
    };
    let access = folder_access(&ctx.db, access_user(user), path).await?;
    if access.can_manage {
        return Ok(());
    }
    if link.kind == ShareLinkKind::Request
        && link.created_by_id.as_deref() == Some(user.id.as_str())
        && access.can_upload
    {
        return Ok(());
    }
    Err(AppError::forbidden("You cannot manage this link"))
}

/// Load a link its caller may manage (`loadManagedLink`).
async fn load_managed_link(ctx: &Ctx, user: &AuthUser, link_id: &str) -> AppResult<ItemRow> {
    let row = load_item_row(&ctx.db, link_id)
        .await?
        .ok_or_else(|| AppError::not_found("Link not found"))?;
    assert_link_manager(ctx, user, &row).await?;
    Ok(row)
}

/// Folder links need a folder row (renames and deletes follow it). Managers of a legacy,
/// row-less folder get one created and owned by them (`folderForLinks`).
async fn folder_for_links(
    ctx: &Ctx,
    user: &AuthUser,
    path: &str,
    kind: ShareLinkKind,
) -> AppResult<(String, String)> {
    if path == "/" {
        return Err(AppError::bad_request("Choose a folder other than the root"));
    }
    let access = folder_access(&ctx.db, access_user(user), path).await?;
    let allowed = if kind == ShareLinkKind::Folder {
        access.can_manage
    } else {
        access.can_manage || access.can_upload
    };
    if !allowed {
        return Err(AppError::forbidden("You cannot share this folder"));
    }
    if !access.exists && !access.can_manage {
        return Err(AppError::forbidden(
            "Only the folder's manager can create links for it",
        ));
    }
    sqlx::query!(
        r#"INSERT INTO folder (id, path, name, "ownerId") VALUES ($1, $2, $3, $4)
        ON CONFLICT (path) DO NOTHING"#,
        new_cuid(),
        path,
        folder_name(path),
        user.id
    )
    .execute(&ctx.db)
    .await?;
    let id = sqlx::query_scalar!("SELECT id FROM folder WHERE path = $1", path)
        .fetch_one(&ctx.db)
        .await?;
    Ok((id, path.to_owned()))
}

/// `assertUnderLinkCap`: active (unrevoked, unexpired) links on the target.
async fn assert_under_link_cap(
    db: &PgPool,
    file_id: Option<&str>,
    folder: Option<(&str, ShareLinkKind)>,
) -> AppResult<()> {
    let active = sqlx::query_scalar!(
        r#"SELECT count(*) AS "count!" FROM share_link
        WHERE (($1::text IS NOT NULL AND "fileId" = $1)
            OR ($2::text IS NOT NULL AND "folderId" = $2 AND kind = $3))
            AND "revokedAt" IS NULL
            AND ("expiresAt" IS NULL OR "expiresAt" > $4)"#,
        file_id,
        folder.map(|(id, _)| id),
        folder.map_or(ShareLinkKind::Folder, |(_, k)| k) as ShareLinkKind,
        now()
    )
    .fetch_one(db)
    .await?;
    if active >= MAX_ACTIVE_LINKS_PER_TARGET {
        return Err(AppError::bad_request(format!(
            "At most {MAX_ACTIVE_LINKS_PER_TARGET} active links are allowed here"
        )));
    }
    Ok(())
}

/// Who receives an emailed link.
struct EmailTarget<'a> {
    recipient: &'a str,
    require_otp: bool,
}

/// What [`create_link_for`] made.
struct Created {
    row: ItemRow,
    target_name: String,
}

/// Authorise the target, then create one link (audited) (`createLinkFor`).
async fn create_link_for(
    ctx: &Ctx,
    user: &AuthUser,
    ip: &str,
    target: &ValidTarget,
    controls: &Controls,
    email: Option<EmailTarget<'_>>,
) -> AppResult<Created> {
    let (file_id, folder_id, target_id, name, kind) = match target {
        ValidTarget::File(id) => {
            let file = assert_write_access(&ctx.db, &ctx.redis, access_user(user), id, false).await?;
            if file.is_mention_restricted {
                return Err(AppError::bad_request(
                    "Mention-restricted files cannot be shared by link",
                ));
            }
            (
                Some(file.id.clone()),
                None,
                file.id,
                file.display_name,
                ShareLinkKind::File,
            )
        }
        ValidTarget::Folder(path, kind) => {
            let (id, path) = folder_for_links(ctx, user, path, *kind).await?;
            let name = folder_name(&path).to_owned();
            (None, Some(id), path, name, *kind)
        }
    };
    assert_under_link_cap(
        &ctx.db,
        file_id.as_deref(),
        folder_id.as_deref().map(|id| (id, kind)),
    )
    .await?;

    let minted = mint_share_token(&ctx.config.better_auth_secret);
    let password_hash = match controls.password.clone().flatten() {
        Some(password) => Some(hash_password(SecretString::from(password)).await?),
        None => None,
    };
    let is_request = kind == ShareLinkKind::Request;
    let id = new_cuid();
    sqlx::query!(
        r#"INSERT INTO share_link (id, kind, "fileId", "folderId", token, "tokenNonce", label,
            "createdById", "expiresAt", "passwordHash", "recipientEmail", "requireOtp",
            "maxUploads", "maxUploadBytes", "allowedExtensions",
            "maxDownloads", "maxViews", "allowDownload")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)"#,
        id,
        kind as ShareLinkKind,
        file_id,
        folder_id,
        minted.token_hash,
        minted.token_nonce,
        controls.label.clone().flatten(),
        user.id,
        controls.expires_at.flatten(),
        password_hash,
        email.as_ref().map(|e| e.recipient),
        email.as_ref().is_some_and(|e| e.require_otp),
        controls.max_uploads.flatten().filter(|_| is_request),
        controls.max_upload_bytes.flatten().filter(|_| is_request),
        &controls
            .allowed_extensions
            .clone()
            .filter(|_| is_request)
            .unwrap_or_default(),
        controls.max_downloads.flatten().filter(|_| !is_request),
        controls.max_views.flatten().filter(|_| !is_request),
        is_request || controls.allow_download.unwrap_or(true)
    )
    .execute(&ctx.db)
    .await?;
    let row = load_item_row(&ctx.db, &id)
        .await?
        .ok_or_else(|| AppError::internal(anyhow::anyhow!("share link {id} vanished after insert")))?;

    let l = &row.link;
    let entry = AuditEntry::new(AuditAction::ShareLinkCreate)
        .actor(&user.id)
        .target(audit_target(kind), &target_id)
        .ip(ip)
        .metadata(json!({
            "linkId": l.id,
            "kind": l.kind,
            "expiresAt": l.expires_at.map(iso),
            "passwordProtected": l.password_hash.is_some(),
            "maxDownloads": l.max_downloads,
            "maxViews": l.max_views,
            "allowDownload": l.allow_download,
            "maxUploads": l.max_uploads,
            "emailed": l.recipient_email.is_some(),
            "requireOtp": l.require_otp,
        }));
    record(&ctx.db, entry).await;
    Ok(Created {
        row,
        target_name: name,
    })
}

const fn audit_target(kind: ShareLinkKind) -> AuditTarget {
    if matches!(kind, ShareLinkKind::File) {
        AuditTarget::File
    } else {
        AuditTarget::Folder
    }
}

/// Audit an action on an existing link: target file id or folder path, as TS does.
async fn audit_link(
    ctx: &Ctx,
    action: AuditAction,
    user: &AuthUser,
    ip: &str,
    row: &ItemRow,
    metadata: serde_json::Value,
) {
    let target_id = row.link.file_id.as_deref().or(row.folder_path.as_deref());
    let entry = AuditEntry {
        actor_id: Some(&user.id),
        action,
        target: Some(audit_target(row.link.kind)),
        target_id,
        ip: Some(ip),
        metadata: Some(metadata),
    };
    record(&ctx.db, entry).await;
}

/// Share links of a file or folder, newest first, for its managers (`listShareLinks`).
pub async fn list_share_links(
    ctx: &Ctx,
    user: &AuthUser,
    origin: &str,
    scope: LinkScope,
) -> AppResult<Vec<ShareLinkItem>> {
    let mut qb = QueryBuilder::<Postgres>::new(ITEM_SELECT);
    match scope {
        LinkScope::File(file_id) => {
            require(
                &ctx.db,
                &ctx.redis,
                Some(access_user(user)),
                &file_id,
                Role::Admin,
            )
            .await?;
            qb.push("WHERE l.\"fileId\" = ")
                .push_bind(file_id)
                .push(" AND l.kind = 'FILE'");
        }
        LinkScope::Folder { path, kind } => {
            let path = folder_path_param(&path)?;
            let access = folder_access(&ctx.db, access_user(user), &path).await?;
            if !access.exists {
                return Ok(Vec::new());
            }
            if !(access.can_manage || (kind == ShareLinkKind::Request && access.can_upload)) {
                return Err(AppError::forbidden("You cannot view this folder's links"));
            }
            qb.push("WHERE fo.path = ")
                .push_bind(path)
                .push(" AND l.kind = ")
                .push_bind(kind);
            if !access.can_manage {
                // Uploaders who are not managers only see their own requests.
                qb.push(" AND l.\"createdById\" = ").push_bind(user.id.clone());
            }
        }
    }
    qb.push(" ORDER BY l.\"createdAt\" DESC LIMIT ")
        .push_bind(LIST_LIMIT);
    let rows = qb.build_query_as::<ItemRow>().fetch_all(&ctx.db).await?;
    let secret = &ctx.config.better_auth_secret;
    Ok(rows.into_iter().map(|r| to_item(origin, secret, r)).collect())
}

/// Recent access log of one link, newest first, for its managers (`getShareLinkActivity`).
pub async fn share_link_activity(
    ctx: &Ctx,
    user: &AuthUser,
    link_id: &str,
) -> AppResult<Vec<ShareActivityItem>> {
    load_managed_link(ctx, user, link_id).await?;
    let rows = sqlx::query!(
        r#"SELECT id, event AS "event: ShareAccessEvent", ip, "userAgent" AS user_agent, detail,
            "createdAt" AS created_at
        FROM share_link_access WHERE "linkId" = $1 ORDER BY "createdAt" DESC LIMIT $2"#,
        link_id,
        ACTIVITY_LIMIT
    )
    .fetch_all(&ctx.db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| ShareActivityItem {
            id: r.id,
            event: r.event,
            ip: r.ip,
            user_agent: r.user_agent,
            detail: r.detail,
            created_at: iso(r.created_at),
        })
        .collect())
}

/// Create a share link for a file, a folder, or a file request into a folder
/// (`createShareLink`).
pub async fn create_share_link(
    ctx: &Ctx,
    user: &AuthUser,
    ip: &str,
    origin: &str,
    input: CreateLinkInput,
) -> AppResult<ShareLinkItem> {
    let (target, controls) = validate_create(input)?;
    let created = create_link_for(ctx, user, ip, &target, &controls, None).await?;
    Ok(to_item(origin, &ctx.config.better_auth_secret, created.row))
}

/// The configured mailer, or the TS "not configured" error.
fn mailer(config: &Config) -> AppResult<Mailer> {
    let email = EmailConfig::from_settings(
        config.email_from.clone(),
        config.resend_api_key.clone(),
        config.smtp_url.clone(),
    )
    .ok_or_else(|| AppError::bad_request("Email is not configured on this server"))?;
    // ponytail: one transport per call; share emails are rare. Keep a Mailer in the app
    // state if email volume grows.
    Mailer::new(email)
}

/// Who sends what to whom in a magic-link email.
struct MailParts<'a> {
    sender_name: &'a str,
    recipient: &'a str,
    target_name: &'a str,
    message: Option<&'a str>,
}

/// Send the magic-link email of `link` (`deliverShareEmail`). `once` lets the provider drop a
/// repeat of this mail; a resend the owner asked for must go out, so it passes `false`.
async fn deliver_share_email(
    ctx: &Ctx,
    mailer: &Mailer,
    origin: &str,
    link: &ShareLink,
    mail: &MailParts<'_>,
    once: bool,
) -> AppResult<()> {
    let url = share_url(origin, link, &ctx.config.better_auth_secret);
    let content = share_link_email(&ShareEmailInput {
        sender_name: mail.sender_name,
        item_name: mail.target_name,
        kind: link.kind,
        url: &url,
        message: mail.message,
        expires_at: link.expires_at.map(|e| e.and_utc()),
        max_views: link.max_views,
        require_otp: link.require_otp,
    })?;
    let key = once.then(|| {
        let token_prefix: String = link.token.chars().take(16).collect();
        format!("share-{}-{token_prefix}", link.id)
    });
    let msg = content.to(mail.recipient, key);
    send_email(Some(mailer), &msg).await
}

/// zod `z.email()` (v4 default pattern), on an already trimmed, lower-cased address.
pub(crate) fn is_email(s: &str) -> bool {
    let Some((local, domain)) = s.rsplit_once('@') else {
        return false;
    };
    let local_ok = !local.is_empty()
        && !local.starts_with('.')
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_'+-.".contains(&b))
        && local
            .bytes()
            .last()
            .is_some_and(|b| b.is_ascii_alphanumeric() || b"_+-".contains(&b));
    let labels: Vec<&str> = domain.split('.').collect();
    let Some((tld, hosts)) = labels.split_last() else {
        return false;
    };
    let domain_ok = !hosts.is_empty()
        && hosts.iter().all(|label| {
            label.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
                && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        && tld.len() >= 2
        && tld.bytes().all(|b| b.is_ascii_alphabetic());
    local_ok && domain_ok && !s.contains("..")
}

/// The zod `shareByEmailSchema` minus the link (validated with it).
fn validate_recipients(emails: &[String], message: Option<&str>) -> (Vec<String>, Option<String>, Issues) {
    let mut issues = Issues::default();
    let mut list: Vec<String> = Vec::new();
    let mut bad_address = false;
    for raw in emails {
        let e = js_trim(raw).to_lowercase();
        if !is_email(&e) && !bad_address {
            issues.push("Enter valid email addresses");
            bad_address = true;
        }
        if utf16_len(&e) > 254 {
            issues.push(too_big_string(254));
        }
        if !list.contains(&e) {
            list.push(e);
        }
    }
    if emails.is_empty() {
        issues.push("Add at least one email address");
    }
    if emails.len() > MAX_RECIPIENTS {
        issues.push(format!("At most {MAX_RECIPIENTS} recipients at a time"));
    }
    let message = match message {
        Some(m) if utf16_len(m) > 1000 => {
            issues.push(too_big_string(1000));
            None
        }
        Some(m) => {
            let cleaned: String = m
                .chars()
                .filter(|c| !(is_control(*c) && *c != '\t' && *c != '\n'))
                .collect();
            Some(js_trim(&cleaned).to_owned()).filter(|m| !m.is_empty())
        }
        None => None,
    };
    (list, message, issues)
}

/// Send a personal magic link to each address: one link per recipient, so each can be
/// capped, tracked and revoked on its own; a link whose email failed is deleted again
/// (`shareByEmail`).
pub async fn share_by_email(
    ctx: &Ctx,
    user: &AuthUser,
    ip: &str,
    origin: &str,
    input: ShareByEmailInput,
) -> AppResult<ShareByEmailResult> {
    if !ctx.config.email_enabled() {
        return Err(AppError::bad_request("Email is not configured on this server"));
    }
    let (emails, message, mut issues) = validate_recipients(&input.emails, input.message.as_deref());
    let link_check = validate_create(input.link);
    if let Err(err) = &link_check {
        issues.0.insert(0, err.message().to_owned());
    }
    issues.finish()?;
    let (target, controls) = link_check?;
    let mailer = mailer(&ctx.config)?;

    let mut result = ShareByEmailResult {
        sent: Vec::new(),
        failed: Vec::new(),
        failed_reason: None,
    };
    for email in emails {
        let limit =
            check_rate_limit(&ctx.redis, &format!("share-email:{}", user.id), EMAILS_PER_HOUR).await?;
        if !limit.allowed {
            result.failed.push(email);
            result.failed_reason = Some("Too many emails sent. Try again later.".to_owned());
            continue;
        }
        let recipient = EmailTarget {
            recipient: &email,
            require_otp: input.require_otp,
        };
        let created = match create_link_for(ctx, user, ip, &target, &controls, Some(recipient)).await {
            Ok(created) => created,
            /* Earlier recipients have their mail: report who is left (the link cap, usually). */
            Err(err) if !result.sent.is_empty() => {
                result.failed.push(email);
                result.failed_reason = Some(err.message().to_owned());
                continue;
            }
            Err(err) => return Err(err),
        };
        let link = &created.row.link;
        let parts = MailParts {
            sender_name: &user.name,
            recipient: &email,
            target_name: &created.target_name,
            message: message.as_deref(),
        };
        let delivered = deliver_share_email(ctx, &mailer, origin, link, &parts, true).await;
        if delivered.is_ok() {
            result.sent.push(email);
        } else {
            if let Err(err) = sqlx::query!("DELETE FROM share_link WHERE id = $1", link.id)
                .execute(&ctx.db)
                .await
            {
                tracing::warn!(error = %err, "undelivered share link not removed");
            }
            result.failed.push(email);
        }
    }
    Ok(result)
}

/// Email an existing magic link to its recipient again, same URL (`resendShareEmail`).
pub async fn resend_share_email(
    ctx: &Ctx,
    user: &AuthUser,
    origin: &str,
    link_id: &str,
) -> AppResult<LinkIdResult> {
    if !ctx.config.email_enabled() {
        return Err(AppError::bad_request("Email is not configured on this server"));
    }
    let row = load_managed_link(ctx, user, link_id).await?;
    let link = &row.link;
    let Some(recipient) = link.recipient_email.as_deref() else {
        return Err(AppError::bad_request("This link was not shared by email"));
    };
    if link.revoked_at.is_some() {
        return Err(AppError::bad_request("This link has been revoked"));
    }
    let limit = check_rate_limit(&ctx.redis, &format!("share-email:{}", user.id), EMAILS_PER_HOUR).await?;
    if !limit.allowed {
        return Err(AppError::new(
            AppErrorCode::RateLimited,
            "Too many emails sent. Try again later.",
        ));
    }
    let name = match (&link.kind, &link.file_id) {
        (ShareLinkKind::File, Some(file_id)) => {
            sqlx::query_scalar!(r#"SELECT "displayName" FROM file WHERE id = $1"#, file_id)
                .fetch_optional(&ctx.db)
                .await?
                .unwrap_or_else(|| "a file".to_owned())
        }
        _ => folder_name(row.folder_path.as_deref().unwrap_or("/")).to_owned(),
    };
    let mailer = mailer(&ctx.config)?;
    let parts = MailParts {
        sender_name: &user.name,
        recipient,
        target_name: &name,
        message: None,
    };
    deliver_share_email(ctx, &mailer, origin, link, &parts, false).await?;
    Ok(LinkIdResult {
        link_id: link.id.clone(),
    })
}

/// Change a link's controls (`updateShareLink`). Omitted fields are kept; `password: ""`
/// clears the password, which also signs out every browser that unlocked the link.
pub async fn update_share_link(
    ctx: &Ctx,
    user: &AuthUser,
    ip: &str,
    origin: &str,
    link_id: &str,
    input: ControlsInput,
) -> AppResult<ShareLinkItem> {
    let mut issues = Issues::default();
    if link_id.is_empty() {
        issues.push("Too small: expected string to have >=1 characters");
    }
    let (controls, control_issues) = validate_controls(input, true, true);
    issues.0.extend(control_issues.0);
    issues.finish()?;

    let row = load_managed_link(ctx, user, link_id).await?;
    if row.link.revoked_at.is_some() {
        return Err(AppError::bad_request("A revoked link cannot be changed"));
    }
    let password_hash = match controls.password.clone() {
        Some(Some(password)) => Some(Some(hash_password(SecretString::from(password)).await?)),
        Some(None) => Some(None),
        None => None,
    };

    let mut changed: Vec<&str> = Vec::new();
    let mut qb = QueryBuilder::<Postgres>::new("UPDATE share_link SET ");
    let mut set = qb.separated(", ");
    if let Some(label) = controls.label {
        set.push("label = ").push_bind_unseparated(label);
        changed.push("label");
    }
    if let Some(expires_at) = controls.expires_at {
        set.push("\"expiresAt\" = ").push_bind_unseparated(expires_at);
        changed.push("expiresAt");
    }
    if let Some(hash) = password_hash {
        set.push("\"passwordHash\" = ").push_bind_unseparated(hash);
        changed.push("passwordHash");
    }
    if row.link.kind == ShareLinkKind::Request {
        if let Some(v) = controls.max_uploads {
            set.push("\"maxUploads\" = ").push_bind_unseparated(v);
            changed.push("maxUploads");
        }
        if let Some(v) = controls.max_upload_bytes {
            set.push("\"maxUploadBytes\" = ").push_bind_unseparated(v);
            changed.push("maxUploadBytes");
        }
        if let Some(v) = controls.allowed_extensions {
            set.push("\"allowedExtensions\" = ").push_bind_unseparated(v);
            changed.push("allowedExtensions");
        }
    } else {
        if let Some(v) = controls.max_downloads {
            set.push("\"maxDownloads\" = ").push_bind_unseparated(v);
            changed.push("maxDownloads");
        }
        if let Some(v) = controls.max_views {
            set.push("\"maxViews\" = ").push_bind_unseparated(v);
            changed.push("maxViews");
        }
        if let Some(v) = controls.allow_download {
            set.push("\"allowDownload\" = ").push_bind_unseparated(v);
            changed.push("allowDownload");
        }
    }
    if !changed.is_empty() {
        qb.push(" WHERE id = ").push_bind(&row.link.id);
        qb.build().execute(&ctx.db).await?;
    }
    audit_link(
        ctx,
        AuditAction::ShareLinkUpdate,
        user,
        ip,
        &row,
        json!({ "linkId": row.link.id, "changed": changed }),
    )
    .await;
    reload_item(ctx, origin, &row.link.id).await
}

async fn reload_item(ctx: &Ctx, origin: &str, link_id: &str) -> AppResult<ShareLinkItem> {
    let row = load_item_row(&ctx.db, link_id)
        .await?
        .ok_or_else(|| AppError::not_found("Link not found"))?;
    Ok(to_item(origin, &ctx.config.better_auth_secret, row))
}

/// Replace a link's token: the old URL and every browser grant stop working
/// (`regenerateShareLink`).
pub async fn regenerate_share_link(
    ctx: &Ctx,
    user: &AuthUser,
    ip: &str,
    origin: &str,
    link_id: &str,
) -> AppResult<ShareLinkItem> {
    let row = load_managed_link(ctx, user, link_id).await?;
    if row.link.revoked_at.is_some() {
        return Err(AppError::bad_request("A revoked link cannot be regenerated"));
    }
    let minted = mint_share_token(&ctx.config.better_auth_secret);
    sqlx::query!(
        r#"UPDATE share_link SET token = $2, "tokenNonce" = $3 WHERE id = $1"#,
        row.link.id,
        minted.token_hash,
        minted.token_nonce
    )
    .execute(&ctx.db)
    .await?;
    audit_link(
        ctx,
        AuditAction::ShareLinkRegenerate,
        user,
        ip,
        &row,
        json!({ "linkId": row.link.id }),
    )
    .await;
    reload_item(ctx, origin, &row.link.id).await
}

/// Revoke a share link immediately (`revokeShareLink`); revoking twice is a no-op.
pub async fn revoke_share_link(
    ctx: &Ctx,
    user: &AuthUser,
    ip: &str,
    link_id: &str,
) -> AppResult<LinkIdResult> {
    let row = load_managed_link(ctx, user, link_id).await?;
    if row.link.revoked_at.is_none() {
        sqlx::query!(
            r#"UPDATE share_link SET "revokedAt" = $2 WHERE id = $1"#,
            row.link.id,
            now()
        )
        .execute(&ctx.db)
        .await?;
        audit_link(
            ctx,
            AuditAction::ShareLinkRevoke,
            user,
            ip,
            &row,
            json!({ "linkId": row.link.id }),
        )
        .await;
    }
    Ok(LinkIdResult { link_id: row.link.id })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn controls_validate_like_zod() {
        let ok = ControlsInput {
            label: Some("  Q4\u{7}  ".into()),
            password: Some(String::new()),
            max_views: Some(Some(3)),
            allowed_extensions: Some(vec![".PDF".into(), "pdf".into(), " jpg ".into()]),
            max_upload_mb: Some(Some(2)),
            ..ControlsInput::default()
        };
        let (c, issues) = validate_controls(ok, true, true);
        assert_eq!(issues.0, Vec::<String>::new());
        assert_eq!(c.label, Some(Some("Q4".into())));
        assert_eq!(c.password, Some(None));
        assert_eq!(c.max_views, Some(Some(3)));
        assert_eq!(c.allowed_extensions, Some(vec!["pdf".into(), "jpg".into()]));
        assert_eq!(c.max_upload_bytes, Some(Some(2 * MB)));

        let bad = ControlsInput {
            label: Some("x".repeat(81)),
            expires_at: Some(Some("2001-01-01T00:00:00.000Z".into())),
            password: Some("abc".into()),
            max_downloads: Some(Some(0)),
            max_views: Some(Some(100_001)),
            allowed_extensions: Some(vec!["p d f".into()]),
            ..ControlsInput::default()
        };
        let (_, issues) = validate_controls(bad, true, true);
        assert_eq!(
            issues.0,
            [
                "Too big: expected string to have <=80 characters",
                "Expiry must be in the future",
                "Password must be at least 4 characters",
                "Too small: expected number to be >=1",
                "Too big: expected number to be <=100000",
                "File types must be extensions like pdf or jpg",
            ]
        );
        let (_, issues) = validate_controls(
            ControlsInput {
                expires_at: Some(Some("tomorrow".into())),
                ..ControlsInput::default()
            },
            true,
            false,
        );
        assert_eq!(issues.0, ["Invalid ISO datetime"]);
    }

    #[test]
    fn recipients_validate_like_zod() {
        let emails = vec![
            " Jane@Example.com ".into(),
            "jane@example.com".into(),
            "bob@ex.io".into(),
        ];
        let (list, message, issues) = validate_recipients(&emails, Some("  hi\u{0}\tthere\n  "));
        assert_eq!(issues.0, Vec::<String>::new());
        assert_eq!(list, ["jane@example.com", "bob@ex.io"]);
        assert_eq!(message.as_deref(), Some("hi\tthere"));
        let (_, _, issues) = validate_recipients(&["not-an-email".into()], None);
        assert_eq!(issues.0, ["Enter valid email addresses"]);
        let (_, _, issues) = validate_recipients(&[], None);
        assert_eq!(issues.0, ["Add at least one email address"]);
        assert!(!is_email("a..b@example.com"));
        assert!(!is_email(".a@example.com"));
        assert!(!is_email("a@example"));
        assert!(is_email("o'neil+tag@mail.example.co"));
    }
}
