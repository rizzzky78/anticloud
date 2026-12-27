//! Folder entities and operations (R5.3; port of `actions/folders.ts` minus folder shares,
//! which are R7).
//!
//! Folders are addressed by path: a legacy folder (derived only from file paths) has no row.
//! Rename and move rewrite the whole subtree (folder rows and file paths) in one transaction
//! that locks the affected folder rows, and rebase paths with `char_length` (the TS
//! `substr(path, from.length + 1)` mixed UTF-16 units with Postgres characters and corrupted
//! paths containing emoji).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{PgConnection, PgPool};

use crate::access::folders::{FolderAccess, ancestor_paths, child_path, folder_name, now_utc, parent_path};
use crate::access::{AccessUser, access_for, assert_can_upload, folder_access, invalidate};
use crate::audit::{AuditAction, AuditTarget};
use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::files::index::bump_search_epoch;
use crate::files::list::list_user_folder_paths;
use crate::files::meta::bust_all_file_meta;
use crate::files::{Actor, audit_as};
use crate::model::Role;
use crate::notify::{NotificationKind, NotifyInput, notify};
use crate::paths::{
    MAX_DEPTH, UPLOAD_CONFLICT_BATCH, display_name_param, folder_name_param, folder_path_param,
    split_extension,
};
use crate::quota::bust_storage_usage;
use crate::redis::RedisHandle;

/// Advisory-lock class of folder-tree rewrites (`pg_advisory_xact_lock(class, key)`).
const TREE_LOCK_CLASS: i32 = 0x0F01;

/// Everything below a path moved, renamed or was deleted: flush the derived caches
/// (`afterTreeChange`).
async fn after_tree_change(redis: &RedisHandle) -> AppResult<()> {
    invalidate(redis, None, None).await?;
    bust_all_file_meta(redis).await;
    bump_search_epoch(redis).await;
    Ok(())
}

/// Folder access, refusing the root and non-managers (`requireFolderManager`).
async fn require_manager(db: &PgPool, user: AccessUser<'_>, path: &str) -> AppResult<FolderAccess> {
    if path == "/" {
        return Err(AppError::bad_request("The root folder cannot be changed"));
    }
    let access = folder_access(db, user, path).await?;
    if !access.can_manage {
        return Err(AppError::forbidden("You cannot manage this folder"));
    }
    Ok(access)
}

/// Make sure a row exists for a manageable legacy folder, owned by the caller
/// (`ensureFolderRow`). Returns the row id.
async fn ensure_folder_row(conn: &mut PgConnection, path: &str, owner_id: &str) -> AppResult<String> {
    sqlx::query!(
        r#"INSERT INTO folder (id, path, name, "ownerId") VALUES ($1, $2, $3, $4) ON CONFLICT (path) DO NOTHING"#,
        crate::ids::new_cuid(),
        path,
        folder_name(path),
        owner_id
    )
    .execute(&mut *conn)
    .await?;
    Ok(sqlx::query_scalar!("SELECT id FROM folder WHERE path = $1", path)
        .fetch_one(&mut *conn)
        .await?)
}

/// Whether a folder row or live file already occupies `path` or below (`pathOccupied`). Other
/// people's trashed files count too: whoever gets a folder row above them could restore them.
async fn path_occupied(db: &PgPool, user_id: &str, path: &str) -> AppResult<bool> {
    let below = format!("{path}/");
    Ok(sqlx::query_scalar!(
        r#"SELECT (
            EXISTS (SELECT 1 FROM folder WHERE path = $1 OR starts_with(path, $2))
            OR EXISTS (SELECT 1 FROM file WHERE ("deletedAt" IS NULL OR "ownerId" IS DISTINCT FROM $3)
                AND ("folderPath" = $1 OR starts_with("folderPath", $2)))
        ) AS "taken!""#,
        path,
        below,
        user_id
    )
    .fetch_one(db)
    .await?)
}

/// `409` when `path` is taken: `message` when something is there to see, another text when only
/// other people's deleted files hold the name.
async fn assert_path_free(db: &PgPool, user_id: &str, path: &str, message: &'static str) -> AppResult<()> {
    if !path_occupied(db, user_id, path).await? {
        return Ok(());
    }
    let live = sqlx::query_scalar!(
        r#"SELECT (
            EXISTS (SELECT 1 FROM folder WHERE path = $1 OR starts_with(path, $2))
            OR EXISTS (SELECT 1 FROM file WHERE "deletedAt" IS NULL
                AND ("folderPath" = $1 OR starts_with("folderPath", $2)))
        ) AS "live!""#,
        path,
        format!("{path}/"),
    )
    .fetch_one(db)
    .await?;
    Err(AppError::conflict(if live {
        message
    } else {
        "Deleted files of another person still use this folder name. Choose another name."
    }))
}

/// Number of segments of a normalised path.
fn depth(path: &str) -> usize {
    path.split('/').filter(|s| !s.is_empty()).count()
}

/// `400` when a folder would end up deeper than any page or route accepts.
fn assert_depth(levels: usize) -> AppResult<()> {
    if levels > MAX_DEPTH {
        return Err(AppError::bad_request(format!(
            "Folders can be at most {MAX_DEPTH} levels deep"
        )));
    }
    Ok(())
}

/// First segment of a path (`/a/b` → `a`), the granularity of the tree lock.
fn root_segment(path: &str) -> &str {
    path.split('/').find(|s| !s.is_empty()).unwrap_or("")
}

/// Id of the nearest `folder` row at or above a path: whose rules an upload was accepted under.
pub async fn governing_folder(db: &PgPool, folder_path: &str) -> AppResult<Option<String>> {
    Ok(sqlx::query_scalar!(
        "SELECT id FROM folder WHERE path = ANY($1) ORDER BY char_length(path) DESC LIMIT 1",
        &ancestor_paths(folder_path)
    )
    .fetch_optional(db)
    .await?)
}

/// Take the tree lock shared, inside the caller's transaction, before inserting a file into
/// `folder_path`. A concurrent rename, move or delete of that subtree holds it exclusively until
/// it commits, so the insert lands either before the rewrite (and is rewritten with it) or after
/// it: then `409` when `governed_by` ([`governing_folder`] before the upload) is no longer there,
/// because the old path has lost its isolation and grants.
pub async fn lock_folder_for_insert(
    conn: &mut PgConnection,
    folder_path: &str,
    governed_by: Option<&str>,
) -> AppResult<()> {
    sqlx::query!(
        r#"SELECT 1 AS "locked!" FROM pg_advisory_xact_lock_shared($1, hashtext($2))"#,
        TREE_LOCK_CLASS,
        root_segment(folder_path)
    )
    .fetch_one(&mut *conn)
    .await?;
    let Some(folder_id) = governed_by else {
        return Ok(());
    };
    let still_there = sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM folder WHERE id = $1 AND path = ANY($2)) AS "exists!""#,
        folder_id,
        &ancestor_paths(folder_path)
    )
    .fetch_one(conn)
    .await?;
    if still_there {
        Ok(())
    } else {
        Err(AppError::conflict(
            "The folder was moved or deleted during the upload. Please upload again.",
        ))
    }
}

/// Take the tree lock exclusively for a rewrite of these paths.
async fn lock_trees(conn: &mut PgConnection, paths: &[&str]) -> AppResult<()> {
    /* Sorted, so two opposite moves cannot deadlock. */
    let mut segments: Vec<&str> = paths.iter().map(|path| root_segment(path)).collect();
    segments.sort_unstable();
    for segment in segments {
        sqlx::query!(
            r#"SELECT 1 AS "locked!" FROM pg_advisory_xact_lock($1, hashtext($2))"#,
            TREE_LOCK_CLASS,
            segment
        )
        .fetch_one(&mut *conn)
        .await?;
    }
    Ok(())
}

/// What the caller may do with a folder (`getFolderInfo`).
pub async fn folder_info(db: &PgPool, user: AccessUser<'_>, path: &str) -> AppResult<FolderAccess> {
    folder_access(db, user, &folder_path_param(path)?).await
}

/// Every folder the caller can see plus their ancestors, sorted: the upload destination
/// choices (`listFolderTargets`).
///
/// ponytail: TS sorts with `localeCompare`; this sorts case-insensitively then bytewise,
/// which differs only for punctuation-heavy names. Use an ICU collator if that shows up.
pub async fn folder_targets(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
) -> AppResult<Vec<String>> {
    let paths = list_user_folder_paths(db, redis, Some(user)).await?;
    let mut all = std::collections::BTreeSet::from(["/".to_owned()]);
    for path in &paths {
        all.extend(crate::access::folders::ancestor_paths(path));
    }
    let mut out: Vec<String> = all.into_iter().collect();
    out.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    Ok(out)
}

/// Pre-upload check of a destination (`checkUploadTarget`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadTargetCheck {
    /// The destination (with `newName` appended when given).
    pub path: String,
    /// The caller may upload here, or create the folder here.
    pub ok: bool,
    /// Why not, or a heads-up.
    pub message: Option<String>,
    /// The upload would create the folder.
    pub will_create: bool,
    /// The destination is (inside) an isolated folder.
    pub isolated: bool,
    /// Name of the dedicated user or group.
    pub dedicated_to: Option<String>,
}

/// Validate an upload destination: an existing `path`, or `new_name` to create inside it.
/// Never creates anything.
pub async fn check_upload_target(
    db: &PgPool,
    user: AccessUser<'_>,
    path: &str,
    new_name: Option<&str>,
) -> AppResult<UploadTargetCheck> {
    let path = folder_path_param(path)?;
    let new_name = new_name.map(folder_name_param).transpose()?;
    let access = folder_access(db, user, &path).await?;
    let isolated = access.isolated || access.inside_isolated;
    let dedicated_to = access.dedication.as_ref().map(|d| d.name.clone());
    let check = |path: String, ok: bool, message: Option<&str>, will_create: bool| UploadTargetCheck {
        path,
        ok,
        message: message.map(str::to_owned),
        will_create,
        isolated,
        dedicated_to: dedicated_to.clone(),
    };
    let Some(name) = new_name else {
        let message = (!access.can_upload).then_some("You don't have permission to add files to this folder");
        return Ok(check(path, access.can_upload, message, false));
    };
    let target = child_path(&path, &name);
    if !access.can_upload {
        return Ok(check(target, false, Some("You can't create folders here"), true));
    }
    let exists = sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM folder WHERE path = $1) AS "exists!""#,
        target
    )
    .fetch_one(db)
    .await?;
    if exists {
        return Ok(check(
            target,
            false,
            Some("A folder with this name already exists here"),
            true,
        ));
    }
    Ok(check(target, true, None, true))
}

/// One planned upload of a conflict check.
#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadEntry {
    /// Destination folder.
    pub folder_path: String,
    /// File name.
    pub name: String,
}

/// An upload that would land next to a visible file of the same name (`UploadConflict`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct UploadConflict {
    /// Index into the request's entries.
    pub index: usize,
    /// Stored name the upload would get.
    pub name: String,
    /// Folder.
    pub folder_path: String,
    /// Newest visible live file with that name there.
    pub file_id: String,
    /// The caller may upload a new version of it (EDITOR+, not read-only).
    pub can_replace: bool,
    /// Visible names in that folder shaped like `base (n).ext`, for "keep both".
    pub taken: Vec<String>,
}

/// Escape LIKE wildcards so a name only matches itself.
fn like_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if matches!(c, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

/// Which entries would land next to a same-named file the caller can see
/// (`findUploadConflicts`). Names of files the caller cannot see are never revealed.
///
/// ponytail: advisory, not a lock; two racing uploads can still create same-named files,
/// which the schema allows.
pub async fn find_upload_conflicts(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    entries: &[UploadEntry],
) -> AppResult<Vec<UploadConflict>> {
    if entries.is_empty() || entries.len() > UPLOAD_CONFLICT_BATCH {
        return Err(AppError::bad_request(format!(
            "Send between 1 and {UPLOAD_CONFLICT_BATCH} entries"
        )));
    }
    let mut cleaned = Vec::with_capacity(entries.len());
    for entry in entries {
        cleaned.push((
            folder_path_param(&entry.folder_path)?,
            display_name_param(&entry.name)?,
        ));
    }
    let (paths, names): (Vec<String>, Vec<String>) = cleaned.iter().cloned().unzip();

    let mut qb = sqlx::QueryBuilder::new(
        r#"SELECT DISTINCT ON (f."folderPath", f."displayName") f.id, f."folderPath" AS folder_path,
            f."displayName" AS display_name, f."isReadOnly" AS is_read_only
        FROM file f JOIN unnest("#,
    );
    qb.push_bind(paths).push("::text[], ").push_bind(names).push(
        r#"::text[]) AS c(folder_path, display_name) ON f."folderPath" = c.folder_path AND f."displayName" = c.display_name
        WHERE "#,
    );
    crate::access::push_accessible_files(&mut qb, Some(user));
    qb.push(r#" ORDER BY f."folderPath", f."displayName", f."createdAt" DESC"#);
    let hits: Vec<(String, String, String, bool)> = qb.build_query_as().fetch_all(db).await?;
    if hits.is_empty() {
        return Ok(Vec::new());
    }

    let mut qb =
        sqlx::QueryBuilder::new(r#"SELECT f."folderPath", f."displayName" FROM file f JOIN unnest("#);
    let patterns: Vec<String> = hits
        .iter()
        .map(|(_, _, name, _)| {
            let (base, ext) = split_extension(name);
            format!("{} (%){}", like_literal(base), like_literal(ext))
        })
        .collect();
    qb.push_bind(hits.iter().map(|h| h.1.clone()).collect::<Vec<_>>())
        .push("::text[], ")
        .push_bind(patterns)
        .push(
            r#"::text[]) AS c(folder_path, pattern) ON f."folderPath" = c.folder_path AND f."displayName" LIKE c.pattern
            WHERE "#,
        );
    crate::access::push_accessible_files(&mut qb, Some(user));
    let taken_rows: Vec<(String, String)> = qb.build_query_as().fetch_all(db).await?;
    let mut taken: HashMap<String, Vec<String>> = HashMap::new();
    for (folder, name) in taken_rows {
        taken.entry(folder).or_default().push(name);
    }

    let mut replaceable: HashMap<(String, String), (String, bool)> = HashMap::new();
    for (id, folder, name, read_only) in hits {
        let level = access_for(db, redis, Some(user), &id).await?;
        let ok =
            level.is_some_and(|l| l.at_least(Role::Editor)) && (!read_only || user.role == Role::Superadmin);
        replaceable.insert((folder, name), (id, ok));
    }
    Ok(cleaned
        .into_iter()
        .enumerate()
        .filter_map(|(index, (folder_path, name))| {
            let (file_id, can_replace) = replaceable.get(&(folder_path.clone(), name.clone()))?.clone();
            Some(UploadConflict {
                index,
                taken: taken.get(&folder_path).cloned().unwrap_or_default(),
                name,
                folder_path,
                file_id,
                can_replace,
            })
        })
        .collect())
}

/// Dedication and isolation settings sent by the folder dialogs.
#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
pub struct DedicationInput {
    /// Dedicated user or group, `null` for none.
    pub target: Option<DedicationTarget>,
    /// Level granted inside (`VIEWER`, `EDITOR` default, `ADMIN`).
    #[serde(default = "default_dedicated_role")]
    pub role: Role,
    /// Hide the subtree from non-members.
    #[serde(default)]
    pub isolated: bool,
}

const fn default_dedicated_role() -> Role {
    Role::Editor
}

/// A dedication target.
#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
pub struct DedicationTarget {
    /// `user` or `group`.
    #[serde(rename = "type")]
    pub kind: crate::access::folders::DedicationKind,
    /// User or group id.
    pub id: String,
}

/// Columns to write plus who to tell.
struct ResolvedDedication {
    user_id: Option<String>,
    group_id: Option<String>,
    role: Role,
    isolated: bool,
    label: Option<String>,
    recipients: Vec<String>,
}

/// Validate a dedication target (`resolveDedication`).
async fn resolve_dedication(
    db: &PgPool,
    input: &DedicationInput,
    actor_id: &str,
) -> AppResult<ResolvedDedication> {
    if !matches!(input.role, Role::Viewer | Role::Editor | Role::Admin) {
        return Err(AppError::bad_request("Invalid dedicated role"));
    }
    let mut resolved = ResolvedDedication {
        user_id: None,
        group_id: None,
        role: input.role,
        isolated: input.isolated,
        label: None,
        recipients: Vec::new(),
    };
    let Some(target) = &input.target else {
        return Ok(resolved);
    };
    if target.id.is_empty() || target.id.chars().count() > 64 {
        return Err(AppError::bad_request("Invalid dedication target"));
    }
    match target.kind {
        crate::access::folders::DedicationKind::User => {
            let user = sqlx::query!(r#"SELECT id, name FROM "user" WHERE id = $1"#, target.id)
                .fetch_optional(db)
                .await?
                .ok_or_else(|| AppError::not_found("User not found"))?;
            if user.id != actor_id {
                resolved.recipients.push(user.id.clone());
            }
            resolved.user_id = Some(user.id);
            resolved.label = Some(user.name);
        }
        crate::access::folders::DedicationKind::Group => {
            let group = sqlx::query!(r#"SELECT id, name FROM "group" WHERE id = $1"#, target.id)
                .fetch_optional(db)
                .await?
                .ok_or_else(|| AppError::not_found("Group not found"))?;
            resolved.recipients = sqlx::query_scalar!(
                r#"SELECT "userId" FROM group_member WHERE "groupId" = $1 LIMIT 500"#,
                group.id
            )
            .fetch_all(db)
            .await?
            .into_iter()
            .filter(|id| id != actor_id)
            .collect();
            resolved.group_id = Some(group.id);
            resolved.label = Some(group.name);
        }
    }
    Ok(resolved)
}

/// Share-role label shown in notifications.
const fn role_label(role: Role) -> &'static str {
    match role {
        Role::Viewer => "Viewer",
        Role::Editor => "Editor",
        Role::Admin => "Manager",
        Role::Superadmin => "SUPERADMIN",
        Role::Guest => "GUEST",
    }
}

/// Tell newly assigned users about a dedicated folder (`notifyDedication`).
async fn notify_dedication(ctx: &Ctx, actor: &Actor<'_>, folder: &str, recipients: &[String], role: Role) {
    if recipients.is_empty() {
        return;
    }
    let message = format!(
        "{} assigned you the dedicated folder \"{folder}\" as {}.",
        actor.name,
        role_label(role)
    );
    let input = NotifyInput {
        kind: NotificationKind::Share,
        message: &message,
        file_id: None,
    };
    if let Err(err) = notify(&ctx.db, &ctx.redis, recipients, &input).await {
        tracing::warn!(error = ?err.source_error(), "failed to notify dedicated folder recipients");
    }
}

/// `{ path }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PathResult {
    /// The folder's (new) path.
    pub path: String,
}

/// Create a folder inside `parent`, optionally dedicated and isolated (`createFolder`).
pub async fn create_folder(
    ctx: &Ctx,
    actor: &Actor<'_>,
    parent: &str,
    name: &str,
    dedication: Option<&DedicationInput>,
) -> AppResult<PathResult> {
    let parent = folder_path_param(parent)?;
    let name = folder_name_param(name)?;
    /* A guest is never more than a viewer in a governed folder, so could not use their own. */
    if actor.role == Role::Guest {
        return Err(AppError::forbidden("Guest accounts cannot create folders"));
    }
    assert_can_upload(&ctx.db, actor.access(), &parent).await?;
    let path = child_path(&parent, &name);
    assert_depth(depth(&path))?;
    /* The new row makes the caller ADMIN of everything below it, so a legacy folder that
    already holds something may only be claimed by whoever manages it. */
    let existing = folder_access(&ctx.db, actor.access(), &path).await?;
    let taken = "A folder with this name already exists here";
    if existing.exists {
        return Err(AppError::conflict(taken));
    }
    if !existing.can_manage {
        assert_path_free(&ctx.db, actor.id, &path, taken).await?;
    }
    let resolved = match dedication {
        Some(input) => Some(resolve_dedication(&ctx.db, input, actor.id).await?),
        None => None,
    };
    let (role, isolated) = resolved
        .as_ref()
        .map_or((Role::Editor, false), |r| (r.role, r.isolated));
    sqlx::query!(
        r#"INSERT INTO folder (id, path, name, "ownerId", "dedicatedUserId", "dedicatedGroupId", "dedicatedRole", isolated)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"#,
        crate::ids::new_cuid(),
        path,
        name,
        actor.id,
        resolved.as_ref().and_then(|r| r.user_id.clone()),
        resolved.as_ref().and_then(|r| r.group_id.clone()),
        role as Role,
        isolated
    )
    .execute(&ctx.db)
    .await?;
    bump_search_epoch(&ctx.redis).await;
    if resolved.as_ref().is_some_and(|r| r.label.is_some() || r.isolated) {
        invalidate(&ctx.redis, None, None).await?;
    }
    let metadata = resolved
        .as_ref()
        .map(|r| json!({ "dedicatedTo": r.label, "role": r.role, "isolated": r.isolated }));
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FolderCreate,
        AuditTarget::Folder,
        &path,
        metadata,
    )
    .await;
    if let Some(resolved) = &resolved {
        notify_dedication(ctx, actor, &name, &resolved.recipients, resolved.role).await;
    }
    Ok(PathResult { path })
}

/// `{ success: true }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct Success {
    /// Always `true`.
    pub success: bool,
}

/// Change a folder's dedication and isolation (`configureFolder`). Only the folder's owner
/// or a superadmin; managers through a share may not.
pub async fn configure_folder(
    ctx: &Ctx,
    actor: &Actor<'_>,
    path: &str,
    settings: &DedicationInput,
) -> AppResult<Success> {
    let path = folder_path_param(path)?;
    if path == "/" {
        return Err(AppError::bad_request("The root folder cannot be changed"));
    }
    let access = folder_access(&ctx.db, actor.access(), &path).await?;
    if !access.can_configure {
        return Err(AppError::forbidden(
            "Only the folder owner can change its dedicated settings",
        ));
    }
    let mut conn = ctx.db.acquire().await?;
    let folder_id = ensure_folder_row(&mut conn, &path, actor.id).await?;
    let before = sqlx::query!(
        r#"SELECT name, "dedicatedUserId" AS dedicated_user_id, "dedicatedGroupId" AS dedicated_group_id
        FROM folder WHERE id = $1"#,
        folder_id
    )
    .fetch_one(&mut *conn)
    .await?;
    drop(conn);
    let resolved = resolve_dedication(&ctx.db, settings, actor.id).await?;
    sqlx::query!(
        r#"UPDATE folder SET "dedicatedUserId" = $2, "dedicatedGroupId" = $3, "dedicatedRole" = $4, isolated = $5
        WHERE id = $1"#,
        folder_id,
        resolved.user_id,
        resolved.group_id,
        resolved.role as Role,
        resolved.isolated
    )
    .execute(&ctx.db)
    .await?;
    invalidate(&ctx.redis, None, None).await?;
    bump_search_epoch(&ctx.redis).await;
    /* Notify only people newly assigned. */
    if resolved.user_id != before.dedicated_user_id || resolved.group_id != before.dedicated_group_id {
        notify_dedication(ctx, actor, &before.name, &resolved.recipients, resolved.role).await;
    }
    let target_type = settings.target.as_ref().map(|t| t.kind);
    let metadata = json!({
        "dedicatedTo": resolved.label,
        "targetType": target_type,
        "role": resolved.role,
        "isolated": resolved.isolated,
    });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FolderConfigure,
        AuditTarget::Folder,
        &path,
        Some(metadata),
    )
    .await;
    Ok(Success { success: true })
}

/// `423 READ_ONLY` when a live file below `path` is read-only and the caller is not a superadmin:
/// a folder change must not do what the file itself refuses. Call it under the tree lock.
async fn assert_no_read_only_files(
    conn: &mut PgConnection,
    actor: &Actor<'_>,
    path: &str,
    below: &str,
) -> AppResult<()> {
    if actor.role == Role::Superadmin {
        return Ok(());
    }
    let count = sqlx::query_scalar!(
        r#"SELECT COUNT(*) AS "count!" FROM file
        WHERE "isReadOnly" AND "deletedAt" IS NULL AND ("folderPath" = $1 OR starts_with("folderPath", $2))"#,
        path,
        below
    )
    .fetch_one(conn)
    .await?;
    let message = match count {
        0 => return Ok(()),
        1 => "This folder contains a read-only file. Turn off read-only on it first.".to_owned(),
        n => format!("This folder contains {n} read-only files. Turn off read-only on them first."),
    };
    Err(AppError::new(AppErrorCode::ReadOnly, message))
}

/// Move the subtree at `from` to `to` (`relocate`): folder rows and file paths are rewritten
/// in one transaction holding the tree lock and the subtree's folder row locks.
async fn relocate(
    ctx: &Ctx,
    actor: &Actor<'_>,
    from: &str,
    to: &str,
    action: AuditAction,
) -> AppResult<PathResult> {
    if !crate::access::folders::needs_relocation(from, to)? {
        return Ok(PathResult {
            path: from.to_owned(),
        });
    }
    require_manager(&ctx.db, actor.access(), from).await?;
    let taken = "A folder or files already exist at the destination";
    assert_path_free(&ctx.db, actor.id, to, taken).await?;

    let below = format!("{from}/");
    let mut tx = ctx.db.begin().await?;
    lock_trees(&mut tx, &[from, to]).await?;
    if depth(to) > depth(from) {
        let deepest = sqlx::query_scalar!(
            r#"SELECT p.path AS "path!" FROM (
                SELECT path FROM folder WHERE starts_with(path, $1)
                UNION SELECT "folderPath" FROM file WHERE starts_with("folderPath", $1)
            ) p ORDER BY array_length(string_to_array(p.path, '/'), 1) DESC LIMIT 1"#,
            below
        )
        .fetch_optional(&mut *tx)
        .await?;
        let inside = deepest.map_or(0, |path| depth(&path) - depth(from));
        assert_depth(depth(to) + inside)?;
    }
    assert_no_read_only_files(&mut tx, actor, from, &below).await?;
    ensure_folder_row(&mut tx, from, actor.id).await?;
    sqlx::query!(
        "SELECT id FROM folder WHERE path = $1 OR starts_with(path, $2) FOR UPDATE",
        from,
        below
    )
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query!(
        r#"UPDATE folder SET path = $2 || substr(path, char_length($1) + 1)
        WHERE path = $1 OR starts_with(path, $3)"#,
        from,
        to,
        below
    )
    .execute(&mut *tx)
    .await?;
    sqlx::query!("UPDATE folder SET name = $2 WHERE path = $1", to, folder_name(to))
        .execute(&mut *tx)
        .await?;
    sqlx::query!(
        r#"UPDATE file SET "folderPath" = $2 || substr("folderPath", char_length($1) + 1)
        WHERE "folderPath" = $1 OR starts_with("folderPath", $3)"#,
        from,
        to,
        below
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    after_tree_change(&ctx.redis).await?;
    drive::queue_sync_subtree(ctx, to).await;
    let metadata = json!({ "from": from, "to": to });
    audit_as(&ctx.db, actor, action, AuditTarget::Folder, to, Some(metadata)).await;
    Ok(PathResult { path: to.to_owned() })
}

/// Rename a folder in place (`renameFolder`).
pub async fn rename_folder(ctx: &Ctx, actor: &Actor<'_>, path: &str, name: &str) -> AppResult<PathResult> {
    let path = folder_path_param(path)?;
    let name = folder_name_param(name)?;
    let to = child_path(&parent_path(&path), &name);
    relocate(ctx, actor, &path, &to, AuditAction::FolderRename).await
}

/// Move a folder under another parent the caller may upload into (`moveFolder`).
pub async fn move_folder(
    ctx: &Ctx,
    actor: &Actor<'_>,
    path: &str,
    new_parent: &str,
) -> AppResult<PathResult> {
    let path = folder_path_param(path)?;
    let new_parent = folder_path_param(new_parent)?;
    assert_can_upload(&ctx.db, actor.access(), &new_parent).await?;
    let to = child_path(&new_parent, folder_name(&path));
    relocate(ctx, actor, &path, &to, AuditAction::FolderMove).await
}

/// `{ path, filesTrashed }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FolderDeleted {
    /// The deleted folder.
    pub path: String,
    /// Live files moved to the recycle bin.
    pub files_trashed: u64,
}

/// Delete a folder: every live file below goes to the recycle bin and the folder rows are
/// removed; restored files reappear at their old path (`deleteFolder`). Public files of an isolated
/// folder become private, because the isolation that hid them does not come back with them.
pub async fn delete_folder(ctx: &Ctx, actor: &Actor<'_>, path: &str) -> AppResult<FolderDeleted> {
    let path = folder_path_param(path)?;
    require_manager(&ctx.db, actor.access(), &path).await?;
    let below = format!("{path}/");
    let mut tx = ctx.db.begin().await?;
    lock_trees(&mut tx, &[&path]).await?;
    assert_no_read_only_files(&mut tx, actor, &path, &below).await?;
    sqlx::query!(
        r#"UPDATE file f SET visibility = 'PRIVATE' FROM folder i
        WHERE i.isolated AND (i.path = $1 OR starts_with(i.path, $2))
            AND (f."folderPath" = i.path OR starts_with(f."folderPath", i.path || '/'))
            AND f.visibility = 'PUBLIC'"#,
        path,
        below
    )
    .execute(&mut *tx)
    .await?;
    let trashed = sqlx::query_scalar!(
        r#"UPDATE file SET "deletedAt" = $3
        WHERE "deletedAt" IS NULL AND ("folderPath" = $1 OR starts_with("folderPath", $2))
        RETURNING "ownerId""#,
        path,
        below,
        now_utc()
    )
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query!(
        "DELETE FROM folder WHERE path = $1 OR starts_with(path, $2)",
        path,
        below
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    after_tree_change(&ctx.redis).await?;
    bust_storage_usage(&ctx.redis, trashed.iter().map(Option::as_deref)).await;
    drive::queue_sync_subtree(ctx, &path).await;
    let trashed = trashed.len() as u64;
    let metadata = json!({ "filesTrashed": trashed });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FolderDelete,
        AuditTarget::Folder,
        &path,
        Some(metadata),
    )
    .await;
    Ok(FolderDeleted {
        path,
        files_trashed: trashed,
    })
}
