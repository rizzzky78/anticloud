//! File metadata snapshot and the detail view (R5.2; port of `lib/file-meta.ts` and the data
//! loading of `app/(app)/files/[id]/page.tsx`).

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

use crate::access::{AccessUser, access_for, filter_accessible};
use crate::cache;
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::file_password::is_file_locked;
use crate::files::iso;
use crate::files::list::{block_name, list_user_folder_paths};
use crate::model::{DriveSharing, DriveSyncStatus, File, Role, ScanStatus, Visibility};
use crate::redis::{Namespace, RedisHandle, key};
use crate::scan::{ScanPhase, ScanPolicy, ScannedContent, get_scan_phase, scan_block};

/// Lifetime of a cached metadata record.
const FILEMETA_TTL_SECONDS: u64 = 5 * 60;

/// Serialisable snapshot of a file row (`FileMetaRecord`); the password hash never leaves
/// the server, only `hasPassword` does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[expect(
    clippy::struct_excessive_bools,
    reason = "row and wire shape of the TS record"
)]
pub struct FileMetaRecord {
    /// File id.
    pub id: String,
    /// Owner.
    pub owner_id: Option<String>,
    /// Display name.
    pub display_name: String,
    /// Storage key (blanked before it reaches a browser).
    pub object_key: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// Content version.
    pub version: i32,
    /// When the current content was uploaded (ISO).
    pub content_updated_at: String,
    /// Who uploaded the current content.
    pub content_uploaded_by_id: Option<String>,
    /// Antivirus verdict.
    pub scan_status: Option<ScanStatus>,
    /// Signature name when infected.
    pub scan_signature: Option<String>,
    /// When the verdict was written (ISO).
    pub scanned_at: Option<String>,
    /// Engine and signature database.
    pub scan_engine: Option<String>,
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
    /// Permanent URL token (managers only once it reaches a browser).
    pub permanent_url_token: Option<String>,
    /// TTL expiry (ISO).
    pub expires_at: Option<String>,
    /// Soft-delete time (ISO).
    pub deleted_at: Option<String>,
    /// Creation time (ISO).
    pub created_at: String,
    /// Last update time (ISO).
    pub updated_at: String,
}

impl From<&File> for FileMetaRecord {
    fn from(file: &File) -> Self {
        Self {
            id: file.id.clone(),
            owner_id: file.owner_id.clone(),
            display_name: file.display_name.clone(),
            object_key: file.object_key.clone(),
            mime_type: file.mime_type.clone(),
            size: file.size.to_string(),
            version: file.version,
            content_updated_at: iso(file.content_updated_at),
            content_uploaded_by_id: file.content_uploaded_by_id.clone(),
            scan_status: file.scan_status,
            scan_signature: file.scan_signature.clone(),
            scanned_at: file.scanned_at.map(iso),
            scan_engine: file.scan_engine.clone(),
            visibility: file.visibility,
            folder_path: file.folder_path.clone(),
            guest_access: file.guest_access,
            is_read_only: file.is_read_only,
            is_mention_restricted: file.is_mention_restricted,
            has_password: file.access_password_hash.is_some(),
            permanent_url_token: file.permanent_url_token.clone(),
            expires_at: file.expires_at.map(iso),
            deleted_at: file.deleted_at.map(iso),
            created_at: iso(file.created_at),
            updated_at: iso(file.updated_at),
        }
    }
}

/// `filemeta:<fileId>`.
fn meta_key(file_id: &str) -> String {
    key(Namespace::Filemeta, &[&file_id])
}

/// A live (not deleted, not expired) file's metadata, cache first (`getFileMeta`).
pub async fn get_file_meta(
    db: &PgPool,
    redis: &RedisHandle,
    file_id: &str,
) -> AppResult<Option<FileMetaRecord>> {
    let cache_key = meta_key(file_id);
    let now = crate::access::folders::now_utc();
    if let Some(cached) = cache::get_json::<FileMetaRecord>(redis, &cache_key).await? {
        // Fixed-width ISO strings compare like the times they stand for.
        let expired = cached.expires_at.as_ref().is_some_and(|at| *at <= iso(now));
        return Ok((!expired).then_some(cached));
    }
    let Some(file) = File::find(db, file_id)
        .await?
        .filter(|f| f.deleted_at.is_none() && f.expires_at.is_none_or(|at| at > now))
    else {
        return Ok(None);
    };
    let record = FileMetaRecord::from(&file);
    cache::set_json(redis, &cache_key, &record, Some(FILEMETA_TTL_SECONDS)).await?;
    Ok(Some(record))
}

/// Drop the cached record of one file (`bustFileMeta`). Call after every metadata write;
/// failures are logged, the record expires by TTL.
pub async fn bust_file_meta(redis: &RedisHandle, file_id: &str) {
    if let Err(err) = cache::del(redis, &[&meta_key(file_id)]).await {
        tracing::warn!(error = %err, file_id, "failed to bust file metadata");
    }
}

/// Drop every cached record (folder tree changes).
pub async fn bust_all_file_meta(redis: &RedisHandle) {
    if let Err(err) = cache::del_by_prefix(redis, &key(Namespace::Filemeta, &[&""])).await {
        tracing::warn!(error = %err, "failed to bust file metadata");
    }
}

/// A user mentioned on a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct MentionedUser {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Email.
    pub email: String,
    /// Avatar URL.
    pub image: Option<String>,
    /// Username.
    pub username: Option<String>,
}

/// A derivative or the source of a derivative.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RelatedFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// MIME type.
    pub mime_type: String,
    /// Creation time (ISO).
    pub created_at: String,
}

/// Drive mirror state of a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DriveState {
    /// Sharing mode.
    pub sharing: DriveSharing,
    /// Sync status.
    pub status: DriveSyncStatus,
    /// Link to the Drive copy.
    pub web_view_link: Option<String>,
}

/// Everything the file detail page renders (`GET /api/v1/files/:id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileDetail {
    /// Metadata; `objectKey` blanked, `permanentUrlToken` only for managers.
    pub file: FileMetaRecord,
    /// The caller's access level.
    pub permission_level: Role,
    /// A password must be entered first; every other field below is empty then.
    pub locked: bool,
    /// Owner's name, `Unowned` when none.
    pub owner_name: String,
    /// Starred by the caller.
    pub starred: bool,
    /// `INFECTED` / `SCAN_PENDING` when the gate withholds the bytes from the caller.
    pub scan_blocked: Option<String>,
    /// Where a pending scan stands.
    pub scan_phase: Option<ScanPhase>,
    /// Tag values.
    pub tags: Vec<String>,
    /// Mentioned users.
    pub mentions: Vec<MentionedUser>,
    /// Folder paths the caller can move the file to.
    pub folder_paths: Vec<String>,
    /// Live derivatives, newest first.
    pub derivatives: Vec<RelatedFile>,
    /// Source file of a derivative.
    pub parent_file: Option<RelatedFile>,
    /// Drive mirror state, when linked.
    pub drive: Option<DriveState>,
}

/// The detail view for a signed-in caller. Missing files and files the caller cannot read
/// are both `404` (no existence leak); superadmins also see soft-deleted files.
pub async fn file_detail(
    ctx: &Ctx,
    user: AccessUser<'_>,
    file_id: &str,
    unlock_cookie: Option<&str>,
) -> AppResult<FileDetail> {
    let not_found = || AppError::not_found("File not found");
    let row = File::find(&ctx.db, file_id).await?.ok_or_else(not_found)?;
    let mut file = match get_file_meta(&ctx.db, &ctx.redis, file_id).await? {
        Some(meta) => meta,
        None if user.role == Role::Superadmin => FileMetaRecord::from(&row),
        None => return Err(not_found()),
    };
    let level = access_for(&ctx.db, &ctx.redis, Some(user), file_id)
        .await?
        .ok_or_else(not_found)?;
    file.object_key.clear();
    if !level.at_least(Role::Admin) {
        file.permanent_url_token = None;
    }
    let locked = is_file_locked(
        &row.id,
        row.access_password_hash.as_deref(),
        level,
        unlock_cookie,
        &ctx.config.better_auth_secret,
    );
    let mut detail = FileDetail {
        file,
        permission_level: level,
        locked,
        owner_name: "Unowned".to_owned(),
        starred: false,
        scan_blocked: None,
        scan_phase: None,
        tags: Vec::new(),
        mentions: Vec::new(),
        folder_paths: Vec::new(),
        derivatives: Vec::new(),
        parent_file: None,
        drive: None,
    };
    if locked {
        return Ok(detail);
    }
    let policy = ScanPolicy::from(&*ctx.config);
    detail.scan_blocked =
        block_name(scan_block(policy, ScannedContent::from(&row), Some(user.id))).map(str::to_owned);
    if row.scan_status == Some(ScanStatus::Pending) {
        detail.scan_phase = Some(get_scan_phase(&ctx.redis, &row.object_key).await);
    }
    load_related(ctx, user, &row, &mut detail).await?;
    Ok(detail)
}

/// What the guest viewer `/public/[id]` renders (`GET /api/v1/public/files/:id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PublicFileView {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// Upload time (ISO).
    pub created_at: String,
    /// Owner's name; `null` without an owner, and while the file is locked.
    pub owner_name: Option<String>,
    /// An access password is set.
    pub has_password: bool,
    /// The password must be entered first (on this page's unlock card).
    pub locked: bool,
    /// The antivirus gate withholds the bytes from this viewer.
    pub blocked: bool,
}

/// The guest-capable viewer (`PublicFilePage`): live files only, read through the resolver
/// (anonymous visitors reach `PUBLIC` files only), then the access password. Unknown and
/// unreadable files are both `404`.
pub async fn public_file_view(
    ctx: &Ctx,
    user: Option<AccessUser<'_>>,
    file_id: &str,
    unlock_cookie: Option<&str>,
) -> AppResult<PublicFileView> {
    let not_found = || AppError::not_found("File not found");
    let now = crate::access::folders::now_utc();
    let row = File::find(&ctx.db, file_id)
        .await?
        .filter(|f| f.deleted_at.is_none() && f.expires_at.is_none_or(|at| at > now))
        .ok_or_else(not_found)?;
    let level = access_for(&ctx.db, &ctx.redis, user, file_id)
        .await?
        .ok_or_else(not_found)?;
    let locked = is_file_locked(
        &row.id,
        row.access_password_hash.as_deref(),
        level,
        unlock_cookie,
        &ctx.config.better_auth_secret,
    );
    let owner_name = match (&row.owner_id, locked) {
        (Some(owner_id), false) => {
            sqlx::query_scalar!(r#"SELECT name FROM "user" WHERE id = $1"#, owner_id)
                .fetch_optional(&ctx.db)
                .await?
        }
        _ => None,
    };
    let policy = ScanPolicy::from(&*ctx.config);
    let blocked = scan_block(policy, ScannedContent::from(&row), user.map(|u| u.id)).is_some();
    Ok(PublicFileView {
        id: row.id,
        display_name: row.display_name,
        mime_type: row.mime_type,
        size: row.size.to_string(),
        created_at: iso(row.created_at),
        owner_name,
        has_password: row.access_password_hash.is_some(),
        locked,
        blocked,
    })
}

/// Fill owner, star, tags, mentions, folder paths, derivatives, parent and Drive state.
async fn load_related(ctx: &Ctx, user: AccessUser<'_>, row: &File, detail: &mut FileDetail) -> AppResult<()> {
    let db = &ctx.db;
    if let Some(owner_id) = &row.owner_id {
        let name = sqlx::query_scalar!(r#"SELECT name FROM "user" WHERE id = $1"#, owner_id)
            .fetch_optional(db)
            .await?;
        if let Some(name) = name {
            detail.owner_name = name;
        }
    }
    detail.starred = crate::stars::is_starred(db, user.id, &row.id).await?;
    detail.tags = sqlx::query_scalar!(
        r#"SELECT t.value FROM file_tag ft JOIN tag t ON t.id = ft."tagId" WHERE ft."fileId" = $1"#,
        row.id
    )
    .fetch_all(db)
    .await?;
    detail.mentions = sqlx::query_as!(
        MentionedUser,
        r#"SELECT u.id, u.name, u.email, u.image, u.username
        FROM file_mention m JOIN "user" u ON u.id = m."mentionedUserId" WHERE m."fileId" = $1"#,
        row.id
    )
    .fetch_all(db)
    .await?;
    detail.folder_paths = list_user_folder_paths(db, &ctx.redis, Some(user)).await?;
    detail.derivatives = sqlx::query!(
        r#"SELECT id, "displayName" AS display_name, size, "mimeType" AS mime_type, "createdAt" AS created_at
        FROM file WHERE "derivedFromId" = $1 AND "deletedAt" IS NULL ORDER BY "createdAt" DESC"#,
        row.id
    )
    .fetch_all(db)
    .await?
    .into_iter()
    .map(|d| RelatedFile {
        id: d.id,
        display_name: d.display_name,
        size: d.size.to_string(),
        mime_type: d.mime_type,
        created_at: iso(d.created_at),
    })
    .collect();
    if let Some(parent_id) = &row.derived_from_id {
        detail.parent_file = sqlx::query!(
            r#"SELECT id, "displayName" AS display_name, size, "mimeType" AS mime_type, "createdAt" AS created_at
            FROM file WHERE id = $1"#,
            parent_id
        )
        .fetch_optional(db)
        .await?
        .map(|p| RelatedFile {
            id: p.id,
            display_name: p.display_name,
            size: p.size.to_string(),
            mime_type: p.mime_type,
            created_at: iso(p.created_at),
        });
    }
    /* The other half of a pair may have moved out of the caller's reach since. */
    let related: Vec<String> = detail
        .derivatives
        .iter()
        .chain(&detail.parent_file)
        .map(|f| f.id.clone())
        .collect();
    let visible = filter_accessible(db, Some(user), &related).await?;
    detail.derivatives.retain(|f| visible.contains(&f.id));
    detail.parent_file = detail.parent_file.take().filter(|f| visible.contains(&f.id));
    detail.drive = sqlx::query_as!(
        DriveState,
        r#"SELECT sharing AS "sharing: DriveSharing", status AS "status: DriveSyncStatus",
            "webViewLink" AS web_view_link
        FROM drive_link WHERE "fileId" = $1"#,
        row.id
    )
    .fetch_optional(db)
    .await?;
    Ok(())
}
