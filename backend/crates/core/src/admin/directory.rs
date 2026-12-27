//! System roles (`actions/roles.ts#setSystemRole`), quotas, the admin user list and user search
//! (`actions/users.ts`), R8.2.

use chrono::Utc;
use serde::Serialize;
use serde_json::json;

use super::{SessionOp, SystemRole, guard_superadmin, lock_superadmins, sessions_after_commit};
use crate::access;
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::model::{Role, Timestamp};
use crate::ops::{decode_cursor, encode_cursor, trim_page};
use crate::paths::{js_trim, truncate_utf16, utf16_len};
use crate::quota::effective_quota;
use crate::search::{filter_pattern, ilike_pattern, iso};
use crate::session::AuthUser;

/// Largest per-user quota an admin can set, in MiB.
const QUOTA_MB_MAX: i64 = 100_000_000;
const MIB: i64 = 1024 * 1024;

/// One user search hit. Phase 11.4 data minimisation: no email, no role.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
pub struct UserHit {
    /// User id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Username.
    pub username: Option<String>,
    /// Avatar URL.
    pub image: Option<String>,
}

/// One row of the admin user list (`getUsers`).
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdminUserRow {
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
    /// System role.
    pub role: Role,
    /// ISO-8601 creation time.
    pub created_at: String,
    /// ISO-8601 time the account was disabled, `null` when active.
    pub disabled_at: Option<String>,
    /// Why it was disabled.
    pub disabled_reason: Option<String>,
    /// Whether two-factor authentication is on.
    pub two_factor_enabled: bool,
    /// Bytes owned (live, trashed and versions), as a decimal string.
    pub storage_used: String,
    /// Raw quota in bytes: `null` = deployment default, `"0"` = unlimited.
    pub storage_quota_setting: Option<String>,
    /// Effective quota in bytes, `null` = unlimited.
    pub storage_quota_effective: Option<String>,
}

/// One page of the admin user list.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdminUsersPage {
    /// Users, newest first.
    pub users: Vec<AdminUserRow>,
    /// Pass as `cursor` for older accounts; `null` on the last page.
    pub next_cursor: Option<String>,
}

/// Search users by name, email or username for sharing and mentions (`searchUsers`). Fewer
/// than 2 characters (after trimming, cut to 100) returns nothing, so the directory cannot be
/// dumped in one call; at most 10 hits.
pub async fn search_users(ctx: &Ctx, query: Option<&str>) -> AppResult<Vec<UserHit>> {
    let query =
        query.ok_or_else(|| AppError::bad_request("Invalid input: expected string, received undefined"))?;
    if utf16_len(query) > 200 {
        return Err(AppError::bad_request(
            "Too big: expected string to have <=200 characters",
        ));
    }
    let trimmed = truncate_utf16(js_trim(query), 100);
    if utf16_len(trimmed) < 2 {
        return Ok(Vec::new());
    }
    let pattern = ilike_pattern(trimmed);
    Ok(sqlx::query_as!(
        UserHit,
        r#"SELECT id, name, username, image FROM "user"
           WHERE name ILIKE $1 OR email ILIKE $1 OR username ILIKE $1
           ORDER BY name, id LIMIT 10"#,
        pattern
    )
    .fetch_all(&ctx.db)
    .await?)
}

/// One user's directory entry by id (the uploader badge of `/search`), `404` when unknown.
pub async fn user_hit(ctx: &Ctx, id: &str) -> AppResult<UserHit> {
    sqlx::query_as!(
        UserHit,
        r#"SELECT id, name, username, image FROM "user" WHERE id = $1"#,
        id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(|| AppError::not_found("User not found"))
}

struct UserListRow {
    id: String,
    name: String,
    email: String,
    image: Option<String>,
    username: Option<String>,
    role: Role,
    created_at: Timestamp,
    storage_quota: Option<i64>,
    disabled_at: Option<Timestamp>,
    disabled_reason: Option<String>,
    two_factor_enabled: Option<bool>,
    storage_used: i64,
}

/// One page of users, newest first, with storage usage and quotas (`getUsers` +
/// `usageByOwner`), optionally only those whose name, email or username contains `q`.
/// Usage counts live and trashed files plus their versions, like `usageByOwner`; it is summed
/// per listed user, so a page never aggregates the whole file table.
pub async fn list_users(
    ctx: &Ctx,
    q: Option<&str>,
    cursor: Option<&str>,
    limit: i64,
) -> AppResult<AdminUsersPage> {
    let pattern = filter_pattern(q);
    let (cursor_at, cursor_id) = decode_cursor(cursor).unzip();
    let mut rows = sqlx::query_as!(
        UserListRow,
        r#"SELECT u.id, u.name, u.email, u.image, u.username, u.role AS "role: Role",
                  u."createdAt" AS created_at, u."storageQuota" AS storage_quota,
                  u."disabledAt" AS disabled_at, u."disabledReason" AS disabled_reason,
                  u."twoFactorEnabled" AS two_factor_enabled,
                  (COALESCE((SELECT SUM(f.size) FROM file f WHERE f."ownerId" = u.id), 0)
                   + COALESCE((SELECT SUM(v.size) FROM file_version v JOIN file f ON f.id = v."fileId"
                               WHERE f."ownerId" = u.id), 0))::bigint AS "storage_used!"
           FROM "user" u
           WHERE ($1::text IS NULL OR u.name ILIKE $1 OR u.email ILIKE $1 OR u.username ILIKE $1)
             AND ($2::timestamp IS NULL OR u."createdAt" < $2 OR (u."createdAt" = $2 AND u.id < $3))
           ORDER BY u."createdAt" DESC, u.id DESC
           LIMIT $4"#,
        pattern,
        cursor_at,
        cursor_id,
        limit + 1,
    )
    .fetch_all(&ctx.db)
    .await?;
    let has_more = trim_page(&mut rows, limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|last| encode_cursor(last.created_at, &last.id));
    let default_mb = ctx.config.default_storage_quota_mb;
    let users = rows
        .into_iter()
        .map(|u| AdminUserRow {
            storage_quota_effective: effective_quota(u.role, u.storage_quota, default_mb)
                .map(|q| q.to_string()),
            storage_quota_setting: u.storage_quota.map(|q| q.to_string()),
            storage_used: u.storage_used.to_string(),
            created_at: iso(u.created_at),
            disabled_at: u.disabled_at.map(iso),
            disabled_reason: u.disabled_reason,
            two_factor_enabled: u.two_factor_enabled.unwrap_or(false),
            id: u.id,
            name: u.name,
            email: u.email,
            image: u.image,
            username: u.username,
            role: u.role,
        })
        .collect();
    Ok(AdminUsersPage { users, next_cursor })
}

/// Set a user's storage quota in MiB (`setUserQuota`): `None` = deployment default, `0` =
/// unlimited. Superadmins' quotas only by superadmins.
pub async fn set_user_quota(
    ctx: &Ctx,
    actor: &AuthUser,
    ip: &str,
    user_id: &str,
    quota_mb: Option<f64>,
) -> AppResult<()> {
    let quota_mb = quota_mb.map(whole_mib).transpose()?;
    let role = target_role(ctx, user_id).await?;
    guard_superadmin(actor, role, "Only a superadmin can change a superadmin's quota")?;

    let storage_quota = quota_mb.map(|mb| mb * MIB);
    sqlx::query!(
        r#"UPDATE "user" SET "storageQuota" = $2, "updatedAt" = $3 WHERE id = $1"#,
        user_id,
        storage_quota,
        Utc::now().naive_utc(),
    )
    .execute(&ctx.db)
    .await?;
    let entry = AuditEntry::new(AuditAction::UserSetQuota)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, user_id)
        .metadata(json!({ "quotaMb": quota_mb }));
    record(&ctx.db, entry).await;
    Ok(())
}

/// `z.number().int().min(0).max(100_000_000)`.
fn whole_mib(value: f64) -> AppResult<i64> {
    if value.fract() != 0.0 || !value.is_finite() {
        return Err(AppError::bad_request(
            "Invalid input: expected int, received number",
        ));
    }
    if value < 0.0 {
        return Err(AppError::bad_request("Too small: expected number to be >=0"));
    }
    if value > 1e8 {
        return Err(AppError::bad_request(format!(
            "Too big: expected number to be <={QUOTA_MB_MAX}"
        )));
    }
    #[expect(clippy::cast_possible_truncation, reason = "a whole number within 0..=1e8")]
    Ok(value as i64)
}

async fn target_role(ctx: &Ctx, user_id: &str) -> AppResult<Role> {
    sqlx::query_scalar!(
        r#"SELECT role AS "role: Role" FROM "user" WHERE id = $1"#,
        user_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(|| AppError::not_found("User not found"))
}

/// Change a user's system role (`setSystemRole`). Nobody changes their own role (no
/// self-escalation, the last superadmin cannot demote themselves); only superadmins grant
/// SUPERADMIN or touch a superadmin. The update commits first; sessions are refreshed after,
/// per §3, so the target's next request carries the new role.
pub async fn set_system_role(
    ctx: &Ctx,
    actor: &AuthUser,
    ip: &str,
    user_id: &str,
    new_role: SystemRole,
) -> AppResult<()> {
    if user_id == actor.id {
        return Err(AppError::forbidden("You cannot change your own role"));
    }
    let new_role = Role::from(new_role);
    if new_role == Role::Superadmin && actor.role != Role::Superadmin {
        return Err(AppError::forbidden("Only superadmin can grant superadmin role"));
    }
    let old_role = target_role(ctx, user_id).await?;
    guard_superadmin(actor, old_role, "Only superadmin can modify a superadmin")?;

    let mut tx = ctx.db.begin().await?;
    if old_role == Role::Superadmin || new_role == Role::Superadmin {
        lock_superadmins(&mut tx, actor).await?;
    }
    sqlx::query!(
        r#"UPDATE "user" SET role = $2, "updatedAt" = $3 WHERE id = $1"#,
        user_id,
        new_role as Role,
        Utc::now().naive_utc(),
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    access::invalidate(&ctx.redis, Some(user_id), None).await?;
    let entry = AuditEntry::new(AuditAction::RoleSetSystem)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, user_id)
        .metadata(json!({ "oldRole": old_role, "newRole": new_role }));
    record(&ctx.db, entry).await;

    let message = "Role changed; sessions not yet refreshed, retry";
    sessions_after_commit(&ctx.config, user_id, SessionOp::Refresh, message).await
}
