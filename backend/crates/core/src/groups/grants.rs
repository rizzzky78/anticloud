//! File ↔ group sharing (`actions/groups.ts`, file-managers section).
//!
//! The access decision is the route's (`UnlockedFile<Viewer>` to list, `FileAccess<Admin>` to
//! grant or revoke, as TS `requireAccess`); these services assume it was made. Every grant
//! change bumps the file's perm epoch and the search epoch, where TS calls
//! `invalidatePermCache(null, fileId)` and `invalidateUserSearchCache`.

use chrono::Utc;
use serde_json::json;
use sqlx::PgPool;

use super::types::{FileGroupGrant, GroupGrantInput, iso, parse_expiry};
use crate::access::folders::isolation_excludes_any;
use crate::access::invalidate;
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::Role;
use crate::notify::{self, NotificationKind, NotifyInput};
use crate::redis::RedisHandle;
use crate::session::AuthUser;
use crate::shares::bump_search_epoch;

/// Members told about a new group share (`MAX_NOTIFIED_MEMBERS`).
const MAX_NOTIFIED_MEMBERS: usize = 500;

/// The live (unexpired) group shares of a file, newest first (`getFileGroupPermissions`).
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn file_group_grants(db: &PgPool, file_id: &str) -> AppResult<Vec<FileGroupGrant>> {
    let rows = sqlx::query!(
        r#"SELECT p.id, g.id AS group_id, g.name AS group_name,
            (SELECT COUNT(*) FROM group_member m WHERE m."groupId" = g.id) AS "member_count!",
            p.role AS "role: Role", p."expiresAt" AS expires_at, u.name AS "granted_by?"
        FROM file_group_permission p
        JOIN "group" g ON g.id = p."groupId"
        LEFT JOIN "user" u ON u.id = p."grantedById"
        WHERE p."fileId" = $1 AND (p."expiresAt" IS NULL OR p."expiresAt" > $2)
        ORDER BY p."createdAt" DESC"#,
        file_id,
        Utc::now().naive_utc(),
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| FileGroupGrant {
            id: r.id,
            group_id: r.group_id,
            group_name: r.group_name,
            member_count: r.member_count,
            role: r.role,
            expires_at: r.expires_at.map(iso),
            granted_by: r.granted_by,
        })
        .collect())
}

/// Share a file with a group, or change the group's level or expiry (`grantGroupRole`).
///
/// Members (at most 500, never the actor or the file owner) are notified only when the group
/// gains access or its level changes, not on an expiry-only edit.
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn grant_group_role(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    file_id: &str,
    input: GroupGrantInput<'_>,
) -> AppResult<()> {
    let expiry = parse_expiry(input.expires_at)?;
    let role = Role::from(input.role);
    let group_id = input.group_id;

    let group_name = sqlx::query_scalar!(r#"SELECT name FROM "group" WHERE id = $1"#, group_id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| AppError::not_found("Group not found"))?;
    let file = sqlx::query!(
        r#"SELECT "displayName" AS display_name, "ownerId" AS owner_id, "folderPath" AS folder_path
        FROM "file" WHERE id = $1"#,
        file_id
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("File not found"))?;
    let members = sqlx::query_scalar!(
        r#"SELECT "userId" AS user_id FROM group_member WHERE "groupId" = $1"#,
        group_id,
    )
    .fetch_all(db)
    .await?;
    if isolation_excludes_any(db, &members, &file.folder_path).await? {
        return Err(AppError::bad_request(
            "This file is in an isolated folder that not all members of this group can open. Share the folder with the group first.",
        ));
    }

    // Lock the existing grant so the "level changed" notification decision matches the write.
    let now = Utc::now().naive_utc();
    let mut tx = db.begin().await?;
    let previous = sqlx::query_scalar!(
        r#"SELECT role AS "role: Role" FROM file_group_permission
        WHERE "fileId" = $1 AND "groupId" = $2 FOR UPDATE"#,
        file_id,
        group_id,
    )
    .fetch_optional(&mut *tx)
    .await?;
    sqlx::query!(
        r#"INSERT INTO file_group_permission
            (id, "fileId", "groupId", role, "expiresAt", "grantedById", "createdAt", "updatedAt")
        VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
        ON CONFLICT ("fileId", "groupId") DO UPDATE SET
            role = EXCLUDED.role, "expiresAt" = EXCLUDED."expiresAt",
            "grantedById" = EXCLUDED."grantedById", "updatedAt" = EXCLUDED."updatedAt""#,
        new_cuid(),
        file_id,
        group_id,
        role as Role,
        expiry,
        actor.id,
        now,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    invalidate(redis, None, Some(file_id)).await?;
    bump_search_epoch(redis).await?;

    if previous != Some(role) {
        let recipients = members
            .iter()
            .take(MAX_NOTIFIED_MEMBERS)
            .filter(|id| **id != actor.id && Some(id.as_str()) != file.owner_id.as_deref());
        let message = format!(
            "{} shared \"{}\" with {group_name} as {}.",
            actor.name,
            file.display_name,
            input.role.label()
        );
        notify::notify(
            db,
            redis,
            recipients,
            &NotifyInput {
                kind: NotificationKind::Share,
                message: &message,
                file_id: Some(file_id),
            },
        )
        .await?;
    }

    audit::record(
        db,
        AuditEntry::new(AuditAction::RoleGrantGroup)
            .actor(&actor.id)
            .target(AuditTarget::File, file_id)
            .ip(ip)
            .metadata(json!({ "groupId": group_id, "role": role, "expiresAt": expiry.map(iso) })),
    )
    .await;
    Ok(())
}

/// Stop sharing a file with a group (`revokeGroupRole`); a no-op when there is no grant.
#[tracing::instrument(skip_all, fields(file_id = %file_id))]
pub async fn revoke_group_role(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    file_id: &str,
    group_id: &str,
) -> AppResult<()> {
    let removed = sqlx::query!(
        r#"DELETE FROM file_group_permission WHERE "fileId" = $1 AND "groupId" = $2"#,
        file_id,
        group_id
    )
    .execute(db)
    .await?
    .rows_affected();
    if removed > 0 {
        invalidate(redis, None, Some(file_id)).await?;
        bump_search_epoch(redis).await?;
        audit::record(
            db,
            AuditEntry::new(AuditAction::RoleRevokeGroup)
                .actor(&actor.id)
                .target(AuditTarget::File, file_id)
                .ip(ip)
                .metadata(json!({ "groupId": group_id })),
        )
        .await;
    }
    Ok(())
}
