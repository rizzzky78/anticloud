//! Group CRUD and membership (`actions/groups.ts`, queries, CRUD and membership sections).
//!
//! System admins (`ADMIN`, `SUPERADMIN`) create and delete groups; they and the group's own
//! managers edit it and its member list; every member may leave. A membership change alters
//! every file permission the user inherits through the group, so it bumps that user's perm
//! epoch and the search epoch (`onMembershipChanged`), exactly where TS does.

use serde_json::json;
use sqlx::PgPool;

use super::types::{
    GroupDetail, GroupMemberItem, GroupRef, GroupSummary, GroupsPage, group_description, group_name, iso,
};
use crate::access::invalidate;
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::ids::new_cuid;
use crate::model::Role;
use crate::notify::{self, NotificationKind, NotifyInput};
use crate::ops::trim_page;
use crate::redis::RedisHandle;
use crate::search::filter_pattern;
use crate::session::AuthUser;
use crate::shares::bump_search_epoch;

/// Concurrent epoch bumps when a group delete touches many files or members.
const INVALIDATE_CONCURRENCY: usize = 16;

/// `ADMIN` or `SUPERADMIN` (`isSystemAdmin`).
const fn is_system_admin(role: Role) -> bool {
    role.at_least(Role::Admin)
}

/// Bump the perm epoch of every file, or every user, in `ids` (`Promise.all` over
/// `invalidatePermCache`), [`INVALIDATE_CONCURRENCY`] at a time.
///
/// Chunks of `try_join_all` rather than `buffer_unordered`: a stream closure borrowing the ids
/// makes the handler future fail axum's `Send` bound (higher-ranked lifetime inference).
async fn invalidate_each(redis: &RedisHandle, ids: &[String], files: bool) -> AppResult<()> {
    for chunk in ids.chunks(INVALIDATE_CONCURRENCY) {
        futures::future::try_join_all(chunk.iter().map(|id| {
            let (user, file) = if files {
                (None, Some(id.as_str()))
            } else {
                (Some(id.as_str()), None)
            };
            invalidate(redis, user, file)
        }))
        .await?;
    }
    Ok(())
}

/// `onMembershipChanged`: the user's inherited grants changed, and so did what search may show.
async fn on_membership_changed(redis: &RedisHandle, user_id: &str) -> AppResult<()> {
    invalidate(redis, Some(user_id), None).await?;
    bump_search_epoch(redis).await
}

/// A unique-name violation is the "already exists" conflict, not the generic one.
fn name_clash(err: sqlx::Error) -> AppError {
    let err = AppError::from(err);
    if err.code() == AppErrorCode::Conflict {
        AppError::conflict("A group with this name already exists")
    } else {
        err
    }
}

/// `requireGroupManager`: the group's name when `user` may manage it (system admin, or a
/// manager of this group); `404` for an unknown group, `403` otherwise.
async fn require_group_manager(db: &PgPool, user: &AuthUser, group_id: &str) -> AppResult<String> {
    let group = sqlx::query!(
        r#"SELECT g.name, m."isManager" AS "is_manager?"
        FROM "group" g
        LEFT JOIN group_member m ON m."groupId" = g.id AND m."userId" = $2
        WHERE g.id = $1"#,
        group_id,
        user.id,
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("Group not found"))?;
    if is_system_admin(user.role) || group.is_manager == Some(true) {
        Ok(group.name)
    } else {
        Err(AppError::forbidden("Only group managers can do this"))
    }
}

/// One page of groups (for sharing pickers and the groups page), alphabetical, with the caller's
/// membership (`listGroups`), optionally only those whose name contains `q`. Names are unique,
/// so the cursor is the last name of the page.
#[tracing::instrument(skip_all)]
pub async fn list_groups(
    db: &PgPool,
    user_id: &str,
    q: Option<&str>,
    cursor: Option<&str>,
    limit: i64,
) -> AppResult<GroupsPage> {
    let pattern = filter_pattern(q);
    let after = cursor.filter(|c| !c.contains('\0'));
    let mut rows = sqlx::query!(
        r#"SELECT g.id, g.name, g.description,
            (SELECT COUNT(*) FROM group_member c WHERE c."groupId" = g.id) AS "member_count!",
            mine."isManager" AS "is_manager?"
        FROM "group" g
        LEFT JOIN group_member mine ON mine."groupId" = g.id AND mine."userId" = $1
        WHERE ($2::text IS NULL OR g.name ILIKE $2) AND ($3::text IS NULL OR g.name > $3)
        ORDER BY g.name ASC
        LIMIT $4"#,
        user_id,
        pattern,
        after,
        limit + 1,
    )
    .fetch_all(db)
    .await?;
    let has_more = trim_page(&mut rows, limit);
    let next_cursor = rows.last().filter(|_| has_more).map(|last| last.name.clone());
    let groups = rows
        .into_iter()
        .map(|g| GroupSummary {
            id: g.id,
            name: g.name,
            description: g.description,
            member_count: g.member_count,
            is_member: g.is_manager.is_some(),
            is_manager: g.is_manager.unwrap_or(false),
        })
        .collect();
    Ok(GroupsPage { groups, next_cursor })
}

/// One group with its member list, managers first (`getGroup`). Any signed-in user may read it.
#[tracing::instrument(skip_all, fields(group_id = %group_id))]
pub async fn get_group(db: &PgPool, user: &AuthUser, group_id: &str) -> AppResult<GroupDetail> {
    let group = sqlx::query!(
        r#"SELECT id, name, description FROM "group" WHERE id = $1"#,
        group_id
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("Group not found"))?;
    let members = sqlx::query!(
        r#"SELECT u.id, u.name, u.username, u.email, u.image,
            m."isManager" AS is_manager, m."createdAt" AS created_at
        FROM group_member m
        JOIN "user" u ON u.id = m."userId"
        WHERE m."groupId" = $1
        ORDER BY m."isManager" DESC, m."createdAt" ASC"#,
        group_id,
    )
    .fetch_all(db)
    .await?;

    let mine = members.iter().find(|m| m.id == user.id).map(|m| m.is_manager);
    let is_manager = mine.unwrap_or(false);
    Ok(GroupDetail {
        summary: GroupSummary {
            id: group.id,
            name: group.name,
            description: group.description,
            member_count: i64::try_from(members.len()).unwrap_or(i64::MAX),
            is_member: mine.is_some(),
            is_manager,
        },
        can_manage: is_system_admin(user.role) || is_manager,
        members: members
            .into_iter()
            .map(|m| GroupMemberItem {
                user_id: m.id,
                name: m.name,
                username: m.username,
                email: m.email,
                image: m.image,
                is_manager: m.is_manager,
                joined_at: iso(m.created_at),
            })
            .collect(),
    })
}

/// Create a group (`createGroup`, system admins only). The name is unique; a clash is
/// `409 CONFLICT`.
#[tracing::instrument(skip_all)]
pub async fn create_group(
    db: &PgPool,
    actor: &AuthUser,
    ip: &str,
    name: &str,
    description: Option<&str>,
) -> AppResult<GroupRef> {
    if !is_system_admin(actor.role) {
        return Err(AppError::forbidden("Only administrators can create groups"));
    }
    let name = group_name(name)?;
    let description = group_description(description)?;

    let id = new_cuid();
    let now = chrono::Utc::now().naive_utc();
    sqlx::query!(
        r#"INSERT INTO "group" (id, name, description, "createdById", "createdAt", "updatedAt")
        VALUES ($1, $2, $3, $4, $5, $5)"#,
        id,
        name,
        description,
        actor.id,
        now,
    )
    .execute(db)
    .await
    .map_err(name_clash)?;

    audit::record(
        db,
        AuditEntry::new(AuditAction::GroupCreate)
            .actor(&actor.id)
            .target(AuditTarget::Group, &id)
            .ip(ip)
            .metadata(json!({ "name": name })),
    )
    .await;
    Ok(GroupRef { group_id: id })
}

/// Rename a group or change its description (`updateGroup`, admins and the group's managers).
/// A missing description clears it, as in TS.
#[tracing::instrument(skip_all, fields(group_id = %group_id))]
pub async fn update_group(
    db: &PgPool,
    actor: &AuthUser,
    ip: &str,
    group_id: &str,
    name: &str,
    description: Option<&str>,
) -> AppResult<GroupRef> {
    let name = group_name(name)?;
    let description = group_description(description)?;
    require_group_manager(db, actor, group_id).await?;

    sqlx::query!(
        r#"UPDATE "group" SET name = $2, description = $3, "updatedAt" = $4 WHERE id = $1"#,
        group_id,
        name,
        description,
        chrono::Utc::now().naive_utc(),
    )
    .execute(db)
    .await
    .map_err(name_clash)?;

    audit::record(
        db,
        AuditEntry::new(AuditAction::GroupUpdate)
            .actor(&actor.id)
            .target(AuditTarget::Group, group_id)
            .ip(ip)
            .metadata(json!({ "name": name })),
    )
    .await;
    Ok(GroupRef {
        group_id: group_id.to_owned(),
    })
}

/// Delete a group with its memberships and grants (`deleteGroup`, system admins only).
///
/// Like TS it bumps the epoch of every file the group was granted, and the search epoch.
/// Deviation: it also bumps each former member's epoch, because the cascade drops the group's
/// folder shares and dedicated-folder access too, which no file epoch covers; TS leaves those
/// decisions cached for up to `PERM_TTL`.
#[tracing::instrument(skip_all, fields(group_id = %group_id))]
pub async fn delete_group(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    group_id: &str,
) -> AppResult<GroupRef> {
    if !is_system_admin(actor.role) {
        return Err(AppError::forbidden("Only administrators can delete groups"));
    }

    let mut tx = db.begin().await?;
    let name = sqlx::query_scalar!(r#"SELECT name FROM "group" WHERE id = $1 FOR UPDATE"#, group_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::not_found("Group not found"))?;
    let members = sqlx::query_scalar!(
        r#"SELECT "userId" AS user_id FROM group_member WHERE "groupId" = $1"#,
        group_id
    )
    .fetch_all(&mut *tx)
    .await?;
    let files = sqlx::query_scalar!(
        r#"SELECT "fileId" AS file_id FROM file_group_permission WHERE "groupId" = $1"#,
        group_id
    )
    .fetch_all(&mut *tx)
    .await?;
    sqlx::query!(r#"DELETE FROM "group" WHERE id = $1"#, group_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    invalidate_each(redis, &files, true).await?;
    invalidate_each(redis, &members, false).await?;
    bump_search_epoch(redis).await?;

    audit::record(
        db,
        AuditEntry::new(AuditAction::GroupDelete)
            .actor(&actor.id)
            .target(AuditTarget::Group, group_id)
            .ip(ip)
            .metadata(json!({ "name": name, "members": members.len() })),
    )
    .await;
    Ok(GroupRef {
        group_id: group_id.to_owned(),
    })
}

/// Add a user to a group (`addGroupMember`, admins and the group's managers). Adding an
/// existing member is a no-op; a new member is told unless they added themselves.
#[tracing::instrument(skip_all, fields(group_id = %group_id))]
pub async fn add_group_member(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    group_id: &str,
    user_id: &str,
) -> AppResult<GroupRef> {
    let group_name = require_group_manager(db, actor, group_id).await?;
    let done = GroupRef {
        group_id: group_id.to_owned(),
    };

    let user_exists = sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM "user" WHERE id = $1) AS "exists!""#,
        user_id
    )
    .fetch_one(db)
    .await?;
    if !user_exists {
        return Err(AppError::not_found("User not found"));
    }

    // The unique (groupId, userId) index makes "already a member" race-free.
    let inserted = sqlx::query_scalar!(
        r#"INSERT INTO group_member (id, "groupId", "userId", "createdAt")
        VALUES ($1, $2, $3, $4)
        ON CONFLICT ("groupId", "userId") DO NOTHING
        RETURNING id"#,
        new_cuid(),
        group_id,
        user_id,
        chrono::Utc::now().naive_utc(),
    )
    .fetch_optional(db)
    .await?;
    if inserted.is_none() {
        return Ok(done);
    }

    on_membership_changed(redis, user_id).await?;
    if user_id != actor.id {
        let message = format!("{} added you to the group \"{group_name}\".", actor.name);
        notify::notify(
            db,
            redis,
            [user_id],
            &NotifyInput {
                kind: NotificationKind::Group,
                message: &message,
                file_id: None,
            },
        )
        .await?;
    }
    audit::record(
        db,
        AuditEntry::new(AuditAction::GroupMemberAdd)
            .actor(&actor.id)
            .target(AuditTarget::Group, group_id)
            .ip(ip)
            .metadata(json!({ "userId": user_id })),
    )
    .await;
    Ok(done)
}

/// Remove a member, or leave a group (`removeGroupMember`). Members may always leave;
/// removing someone else needs manage rights. Removing a non-member is a no-op.
#[tracing::instrument(skip_all, fields(group_id = %group_id))]
pub async fn remove_group_member(
    db: &PgPool,
    redis: &RedisHandle,
    actor: &AuthUser,
    ip: &str,
    group_id: &str,
    user_id: &str,
) -> AppResult<GroupRef> {
    let leaving = user_id == actor.id;
    if !leaving {
        require_group_manager(db, actor, group_id).await?;
    }

    let removed = sqlx::query!(
        r#"DELETE FROM group_member WHERE "groupId" = $1 AND "userId" = $2"#,
        group_id,
        user_id
    )
    .execute(db)
    .await?
    .rows_affected();
    if removed > 0 {
        on_membership_changed(redis, user_id).await?;
        let action = if leaving {
            AuditAction::GroupLeave
        } else {
            AuditAction::GroupMemberRemove
        };
        audit::record(
            db,
            AuditEntry::new(action)
                .actor(&actor.id)
                .target(AuditTarget::Group, group_id)
                .ip(ip)
                .metadata(json!({ "userId": user_id })),
        )
        .await;
    }
    Ok(GroupRef {
        group_id: group_id.to_owned(),
    })
}

/// Promote or demote a member (`setGroupManager`, admins and the group's managers). Manager
/// status gates the member list only, never file access, so no epoch moves.
#[tracing::instrument(skip_all, fields(group_id = %group_id))]
pub async fn set_group_manager(
    db: &PgPool,
    actor: &AuthUser,
    ip: &str,
    group_id: &str,
    user_id: &str,
    is_manager: bool,
) -> AppResult<GroupRef> {
    require_group_manager(db, actor, group_id).await?;

    let updated = sqlx::query!(
        r#"UPDATE group_member SET "isManager" = $3 WHERE "groupId" = $1 AND "userId" = $2"#,
        group_id,
        user_id,
        is_manager,
    )
    .execute(db)
    .await?
    .rows_affected();
    if updated == 0 {
        return Err(AppError::not_found("Member not found"));
    }

    audit::record(
        db,
        AuditEntry::new(AuditAction::GroupMemberManager)
            .actor(&actor.id)
            .target(AuditTarget::Group, group_id)
            .ip(ip)
            .metadata(json!({ "userId": user_id, "isManager": is_manager })),
    )
    .await;
    Ok(GroupRef {
        group_id: group_id.to_owned(),
    })
}
