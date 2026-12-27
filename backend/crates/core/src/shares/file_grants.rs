//! Per-user file grants (R7.1; port of `grantFileRole`, `revokeFileRole`,
//! `getFilePermissions` and `leaveShare` in `actions/roles.ts`).
//!
//! A grant is one `file_permission` row per (file, user), optionally time-limited. Every
//! change bumps the file's permission epoch and the search epoch, exactly where TS calls
//! `invalidatePermCache` / `invalidateUserSearchCache`, so the next request already sees it.

use serde::Serialize;
use serde_json::json;
use sqlx::PgPool;

use crate::access::folders::isolation_excludes_any;
use crate::access::{invalidate, require};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::Role;
use crate::notify::{NotificationKind, NotifyInput, notify};
use crate::redis::RedisHandle;
use crate::session::AuthUser;
use crate::shares::common::{ShareRequest, access_user, bump_search_epoch, iso, parse_share_expiry};

/// The grantee of a [`FilePermissionEntry`] (the `user` include of `getFilePermissions`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PermissionUser {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Email address.
    pub email: String,
    /// Avatar URL.
    pub image: Option<String>,
    /// Username.
    pub username: Option<String>,
    /// System role (the UI shows the GUEST cap from it).
    pub role: Role,
}

/// Who granted a [`FilePermissionEntry`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PermissionGrantor {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
}

/// One live grant on a file: the `file_permission` row with its `user` and `grantedBy`
/// includes, the shape `getFilePermissions` returns.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FilePermissionEntry {
    /// Grant id.
    pub id: String,
    /// The file.
    pub file_id: String,
    /// The grantee.
    pub user_id: String,
    /// Granted tier.
    pub role: Role,
    /// Who granted it.
    pub granted_by_id: Option<String>,
    /// Expiry (ISO 8601), `null` for permanent.
    pub expires_at: Option<String>,
    /// Creation time (ISO 8601).
    pub created_at: String,
    /// Last change (ISO 8601).
    pub updated_at: String,
    /// The grantee.
    pub user: PermissionUser,
    /// The grantor, `null` once that account is gone.
    pub granted_by: Option<PermissionGrantor>,
}

/// Grant (or change) `target_user_id`'s tier on a file (`grantFileRole`). Requires `ADMIN` on
/// the file. The recipient is notified when the share is new or its tier changed.
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn grant_file_role(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    file_id: &str,
    target_user_id: &str,
    share: ShareRequest<'_>,
) -> AppResult<()> {
    let expiry = parse_share_expiry(share.expires_at)?;
    require(db, redis, Some(access_user(actor)), file_id, Role::Admin).await?;

    let target = sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE id = $1"#, target_user_id)
        .fetch_optional(db)
        .await?;
    let file = sqlx::query!(
        r#"SELECT "ownerId" AS owner_id, "displayName" AS display_name, "folderPath" AS folder_path
        FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(db)
    .await?;
    let existing = sqlx::query_scalar!(
        r#"SELECT role AS "role: Role" FROM file_permission WHERE "fileId" = $1 AND "userId" = $2"#,
        file_id,
        target_user_id
    )
    .fetch_optional(db)
    .await?;
    if target.is_none() {
        return Err(AppError::not_found("User not found"));
    }
    let file = file.ok_or_else(|| AppError::not_found("File not found"))?;
    if file.owner_id.as_deref() == Some(target_user_id) {
        return Err(AppError::bad_request("The owner already has full access"));
    }
    if target_user_id == actor.id {
        return Err(AppError::bad_request("You cannot change your own access"));
    }
    if isolation_excludes_any(db, &[target_user_id.to_owned()], &file.folder_path).await? {
        return Err(AppError::bad_request(
            "This file is in an isolated folder this person cannot open. Share the folder with them first.",
        ));
    }

    let role = share.role.role();
    sqlx::query!(
        r#"INSERT INTO file_permission (id, "fileId", "userId", role, "expiresAt", "grantedById")
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT ("fileId", "userId")
        DO UPDATE SET role = EXCLUDED.role, "expiresAt" = EXCLUDED."expiresAt",
            "grantedById" = EXCLUDED."grantedById""#,
        new_cuid(),
        file_id,
        target_user_id,
        role as Role,
        expiry,
        actor.id
    )
    .execute(db)
    .await?;

    invalidate(redis, Some(target_user_id), Some(file_id)).await?;
    bump_search_epoch(redis).await?;

    if existing != Some(role) {
        let until = expiry.map_or_else(String::new, |at| format!(" until {}", at.format("%Y-%m-%d")));
        let message = format!(
            "{} shared \"{}\" with you as {}{until}.",
            actor.name,
            file.display_name,
            share.role.label()
        );
        let input = NotifyInput {
            kind: NotificationKind::Share,
            message: &message,
            file_id: Some(file_id),
        };
        notify(db, redis, [target_user_id], &input).await?;
    }

    audit::record(
        db,
        AuditEntry::new(AuditAction::RoleGrantFile)
            .actor(&actor.id)
            .target(AuditTarget::File, file_id)
            .ip(ip)
            .metadata(json!({
                "targetUserId": target_user_id,
                "role": share.role.as_str(),
                "expiresAt": expiry.map(iso),
            })),
    )
    .await;
    Ok(())
}

/// Remove `target_user_id`'s grant on a file (`revokeFileRole`). Requires `ADMIN` on the file;
/// revoking a grant that does not exist still succeeds (and is audited), as in TS.
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn revoke_file_role(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    file_id: &str,
    target_user_id: &str,
) -> AppResult<()> {
    require(db, redis, Some(access_user(actor)), file_id, Role::Admin).await?;
    sqlx::query!(
        r#"DELETE FROM file_permission WHERE "fileId" = $1 AND "userId" = $2"#,
        file_id,
        target_user_id
    )
    .execute(db)
    .await?;

    invalidate(redis, Some(target_user_id), Some(file_id)).await?;
    bump_search_epoch(redis).await?;
    audit::record(
        db,
        AuditEntry::new(AuditAction::RoleRevokeFile)
            .actor(&actor.id)
            .target(AuditTarget::File, file_id)
            .ip(ip)
            .metadata(json!({ "targetUserId": target_user_id })),
    )
    .await;
    Ok(())
}

/// Live (unexpired) grants on a file, newest first (`getFilePermissions`). Anyone who can view
/// the file may see who else has access.
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn file_permissions(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    file_id: &str,
) -> AppResult<Vec<FilePermissionEntry>> {
    require(db, redis, Some(access_user(actor)), file_id, Role::Viewer).await?;
    let rows = sqlx::query!(
        r#"SELECT p.id, p."fileId" AS file_id, p."userId" AS user_id, p.role AS "role: Role",
            p."grantedById" AS granted_by_id, p."expiresAt" AS expires_at,
            p."createdAt" AS created_at, p."updatedAt" AS updated_at,
            u.name AS user_name, u.email AS user_email, u.image AS user_image,
            u.username AS user_username, u.role AS "user_role: Role",
            g.id AS "grantor_id?", g.name AS "grantor_name?"
        FROM file_permission p
        JOIN "user" u ON u.id = p."userId"
        LEFT JOIN "user" g ON g.id = p."grantedById"
        WHERE p."fileId" = $1
            AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))
        ORDER BY p."createdAt" DESC"#,
        file_id
    )
    .fetch_all(db)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| FilePermissionEntry {
            granted_by: r
                .grantor_id
                .zip(r.grantor_name)
                .map(|(id, name)| PermissionGrantor { id, name }),
            user: PermissionUser {
                id: r.user_id.clone(),
                name: r.user_name,
                email: r.user_email,
                image: r.user_image,
                username: r.user_username,
                role: r.user_role,
            },
            id: r.id,
            file_id: r.file_id,
            user_id: r.user_id,
            role: r.role,
            granted_by_id: r.granted_by_id,
            expires_at: r.expires_at.map(iso),
            created_at: iso(r.created_at),
            updated_at: iso(r.updated_at),
        })
        .collect())
}

/// Drop the caller's own grant on a file, removing it from "Shared with me" (`leaveShare`).
/// A no-op (no audit, no cache bump) when there was nothing to leave.
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn leave_share(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    file_id: &str,
) -> AppResult<()> {
    let removed = sqlx::query!(
        r#"DELETE FROM file_permission WHERE "fileId" = $1 AND "userId" = $2"#,
        file_id,
        actor.id
    )
    .execute(db)
    .await?
    .rows_affected();

    if removed > 0 {
        invalidate(redis, Some(&actor.id), Some(file_id)).await?;
        bump_search_epoch(redis).await?;
        audit::record(
            db,
            AuditEntry::new(AuditAction::RoleLeaveFile)
                .actor(&actor.id)
                .target(AuditTarget::File, file_id)
                .ip(ip),
        )
        .await;
    }
    Ok(())
}
