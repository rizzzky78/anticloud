//! Folder shares (R7.3; port of `listFolderShares`, `shareFolder` and `revokeFolderShare` in
//! `actions/folders.ts`).
//!
//! Folders are addressed by their normalised path, as in TS: a legacy folder (one implied only
//! by file paths) has no `folder` row until its first share creates one, owned by the sharer.
//! A share cascades over the whole subtree through `core::access::folders`; every change bumps
//! the global permission epoch, because any file below the folder may be affected.

use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{PgConnection, PgPool};

use crate::access::folders::folder_name;
use crate::access::{folder_access, invalidate};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::{Role, Timestamp};
use crate::notify::{NotificationKind, NotifyInput, notify};
use crate::paths::folder_path_param;
use crate::redis::RedisHandle;
use crate::session::AuthUser;
use crate::shares::common::{ShareRequest, access_user, bump_search_epoch, iso, parse_share_expiry};

/// Who a folder share targets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ShareTarget {
    /// One user.
    User,
    /// Every member of a group.
    Group,
}

impl ShareTarget {
    /// The wire / audit spelling.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Group => "group",
        }
    }
}

/// One share on a folder (`FolderShareItem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FolderShareItem {
    /// Share id (what [`revoke_folder_share`] takes).
    pub id: String,
    /// User or group share.
    pub kind: ShareTarget,
    /// The user or group id.
    pub target_id: String,
    /// User or group name.
    pub name: String,
    /// `@username` or email for a user, `"<n> members"` for a group.
    pub detail: Option<String>,
    /// Granted tier.
    pub role: Role,
    /// Expiry (ISO 8601).
    pub expires_at: Option<String>,
    /// Grantor's name.
    pub granted_by: Option<String>,
}

/// A folder share to create or update (`shareFolderSchema`).
#[derive(Debug, Clone, Copy)]
pub struct FolderShareInput<'a> {
    /// Folder path, normalised by the service.
    pub path: &'a str,
    /// User or group.
    pub target_type: ShareTarget,
    /// The user or group id.
    pub target_id: &'a str,
    /// Tier and expiry.
    pub share: ShareRequest<'a>,
}

/// Fail unless `user` may rename, move, delete or share `path` (`requireFolderManager`).
async fn require_folder_manager(db: &PgPool, user: &AuthUser, path: &str) -> AppResult<()> {
    if path == "/" {
        return Err(AppError::bad_request("The root folder cannot be changed"));
    }
    if !folder_access(db, access_user(user), path).await?.can_manage {
        return Err(AppError::forbidden("You cannot manage this folder"));
    }
    Ok(())
}

/// Live shares on a folder, newest first (`listFolderShares`); anyone who can manage the
/// folder may list them. A folder without a row has none.
#[tracing::instrument(skip_all)]
pub async fn list_folder_shares(
    db: &PgPool,
    actor: &AuthUser,
    path: &str,
) -> AppResult<Vec<FolderShareItem>> {
    let path = folder_path_param(path)?;
    require_folder_manager(db, actor, &path).await?;
    let rows = sqlx::query!(
        r#"SELECT p.id, p.role AS "role: Role", p."expiresAt" AS expires_at,
            u.id AS "user_id?", u.name AS "user_name?", u.username AS "user_username?",
            u.email AS "user_email?", u.role AS "user_role?: Role",
            gr.id AS "group_id?", gr.name AS "group_name?",
            (SELECT COUNT(*) FROM group_member m WHERE m."groupId" = gr.id) AS "group_members!",
            g.name AS "granted_by?"
        FROM folder_permission p
        JOIN folder fo ON fo.id = p."folderId"
        LEFT JOIN "user" u ON u.id = p."userId"
        LEFT JOIN "group" gr ON gr.id = p."groupId"
        LEFT JOIN "user" g ON g.id = p."grantedById"
        WHERE fo.path = $1
            AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))
        ORDER BY p."createdAt" DESC"#,
        path
    )
    .fetch_all(db)
    .await?;

    Ok(rows
        .into_iter()
        .filter_map(|r| {
            let (kind, target_id, name, detail) = match (r.user_id, r.user_name, r.group_id, r.group_name) {
                (Some(id), Some(name), _, _) => {
                    let handle = r
                        .user_username
                        .filter(|u| !u.is_empty())
                        .map_or_else(|| r.user_email.unwrap_or_default(), |u| format!("@{u}"));
                    let detail = if r.user_role == Some(Role::Guest) {
                        format!("{handle} · guest account, can only view")
                    } else {
                        handle
                    };
                    (ShareTarget::User, id, name, Some(detail))
                }
                (_, _, Some(id), Some(name)) => (
                    ShareTarget::Group,
                    id,
                    name,
                    Some(match r.group_members {
                        1 => "1 member".to_owned(),
                        n => format!("{n} members"),
                    }),
                ),
                _ => return None,
            };
            Some(FolderShareItem {
                id: r.id,
                kind,
                target_id,
                name,
                detail,
                role: r.role,
                expires_at: r.expires_at.map(iso),
                granted_by: r.granted_by,
            })
        })
        .collect())
}

/// Create or update the share row of `input` on a folder; returns the tier it had before.
async fn upsert_share(
    conn: &mut PgConnection,
    folder_id: &str,
    input: &FolderShareInput<'_>,
    expiry: Option<Timestamp>,
    granted_by: &str,
) -> AppResult<Option<Role>> {
    let role = input.share.role.role();
    let previous = match input.target_type {
        ShareTarget::User => {
            let previous = sqlx::query_scalar!(
                r#"SELECT role AS "role: Role" FROM folder_permission
                WHERE "folderId" = $1 AND "userId" = $2"#,
                folder_id,
                input.target_id
            )
            .fetch_optional(&mut *conn)
            .await?;
            sqlx::query!(
                r#"INSERT INTO folder_permission (id, "folderId", "userId", role, "expiresAt", "grantedById")
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT ("folderId", "userId")
                DO UPDATE SET role = EXCLUDED.role, "expiresAt" = EXCLUDED."expiresAt",
                    "grantedById" = EXCLUDED."grantedById""#,
                new_cuid(),
                folder_id,
                input.target_id,
                role as Role,
                expiry,
                granted_by
            )
            .execute(&mut *conn)
            .await?;
            previous
        }
        ShareTarget::Group => {
            let previous = sqlx::query_scalar!(
                r#"SELECT role AS "role: Role" FROM folder_permission
                WHERE "folderId" = $1 AND "groupId" = $2"#,
                folder_id,
                input.target_id
            )
            .fetch_optional(&mut *conn)
            .await?;
            sqlx::query!(
                r#"INSERT INTO folder_permission (id, "folderId", "groupId", role, "expiresAt", "grantedById")
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT ("folderId", "groupId")
                DO UPDATE SET role = EXCLUDED.role, "expiresAt" = EXCLUDED."expiresAt",
                    "grantedById" = EXCLUDED."grantedById""#,
                new_cuid(),
                folder_id,
                input.target_id,
                role as Role,
                expiry,
                granted_by
            )
            .execute(&mut *conn)
            .await?;
            previous
        }
    };
    Ok(previous)
}

/// Share a folder (and everything below it) with a user or a group (`shareFolder`). Creates
/// the folder row for a legacy folder, owned by the caller. Recipients are notified when the
/// share is new or its tier changed; group shares notify every member except the caller.
#[tracing::instrument(skip_all)]
pub async fn share_folder(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    input: FolderShareInput<'_>,
) -> AppResult<()> {
    let path = folder_path_param(input.path)?;
    let expiry = parse_share_expiry(input.share.expires_at)?;
    require_folder_manager(db, actor, &path).await?;
    let role = input.share.role.role();

    let mut tx = db.begin().await?;
    /* `ensureFolderRow`: a no-op when the row exists. */
    sqlx::query!(
        r#"INSERT INTO folder (id, path, name, "ownerId") VALUES ($1, $2, $3, $4)
        ON CONFLICT (path) DO NOTHING"#,
        new_cuid(),
        path,
        folder_name(&path),
        actor.id
    )
    .execute(&mut *tx)
    .await?;
    let folder = sqlx::query!("SELECT id, name FROM folder WHERE path = $1", path)
        .fetch_one(&mut *tx)
        .await?;

    let (target_name, members) = match input.target_type {
        ShareTarget::User => {
            if input.target_id == actor.id {
                return Err(AppError::bad_request("You cannot share with yourself"));
            }
            let name = sqlx::query_scalar!(r#"SELECT name FROM "user" WHERE id = $1"#, input.target_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| AppError::not_found("User not found"))?;
            (name, vec![input.target_id.to_owned()])
        }
        ShareTarget::Group => {
            let name = sqlx::query_scalar!(r#"SELECT name FROM "group" WHERE id = $1"#, input.target_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| AppError::not_found("Group not found"))?;
            let members = sqlx::query_scalar!(
                r#"SELECT "userId" AS user_id FROM group_member WHERE "groupId" = $1 LIMIT 500"#,
                input.target_id
            )
            .fetch_all(&mut *tx)
            .await?;
            (name, members)
        }
    };
    let previous = upsert_share(&mut tx, &folder.id, &input, expiry, &actor.id).await?;
    let recipients: Vec<String> = if previous == Some(role) {
        Vec::new()
    } else {
        members.into_iter().filter(|id| *id != actor.id).collect()
    };
    tx.commit().await?;

    invalidate(redis, None, None).await?;
    bump_search_epoch(redis).await?;

    let with = match input.target_type {
        ShareTarget::Group => target_name.as_str(),
        ShareTarget::User => "you",
    };
    let message = format!(
        "{} shared the folder \"{}\" with {with} as {}.",
        actor.name,
        folder.name,
        input.share.role.label()
    );
    let notice = NotifyInput {
        kind: NotificationKind::Share,
        message: &message,
        file_id: None,
    };
    notify(db, redis, &recipients, &notice).await?;

    audit::record(
        db,
        AuditEntry::new(AuditAction::FolderShare)
            .actor(&actor.id)
            .target(AuditTarget::Folder, &path)
            .ip(ip)
            .metadata(json!({
                "targetType": input.target_type.as_str(),
                "targetId": input.target_id,
                "role": input.share.role.as_str(),
                "expiresAt": expiry.map(iso),
            })),
    )
    .await;
    Ok(())
}

/// Remove one folder share by its id (`revokeFolderShare`); the caller must be able to manage
/// the shared folder.
#[tracing::instrument(skip_all)]
pub async fn revoke_folder_share(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    share_id: &str,
) -> AppResult<()> {
    let path = sqlx::query_scalar!(
        r#"SELECT fo.path FROM folder_permission p JOIN folder fo ON fo.id = p."folderId" WHERE p.id = $1"#,
        share_id
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("Share not found"))?;
    require_folder_manager(db, actor, &path).await?;

    sqlx::query!("DELETE FROM folder_permission WHERE id = $1", share_id)
        .execute(db)
        .await?;
    invalidate(redis, None, None).await?;
    bump_search_epoch(redis).await?;
    audit::record(
        db,
        AuditEntry::new(AuditAction::FolderUnshare)
            .actor(&actor.id)
            .target(AuditTarget::Folder, &path)
            .ip(ip)
            .metadata(json!({ "shareId": share_id })),
    )
    .await;
    Ok(())
}
