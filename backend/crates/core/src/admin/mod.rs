//! Admin user lifecycle, system roles, quotas and the user directory (R8.1, R8.2):
//! `actions/admin-users.ts`, `actions/roles.ts#setSystemRole` and `actions/users.ts`.
//!
//! Admins manage non-superadmin accounts; only superadmins act on superadmins, and nobody
//! disables, deletes or re-roles their own account here. Inputs are validated here, in the zod
//! schema's field order and with its messages, issues joined with `"; "`.
//!
//! Bridge ordering (`RUST_MIGRATION.md` R8 §3):
//! - create and reset password fetch the hash from the bridge **before** touching the database,
//!   so a bridge outage changes nothing;
//! - disable, enable, delete and role changes commit **first** (a disabled or deleted account
//!   can no longer start a Better-Auth session), audit the committed change, then revoke or
//!   refresh sessions with [`BRIDGE_RETRIES`] retries. When the bridge still fails the request
//!   is a `500` naming what to retry; the open sessions stay valid until then, the same
//!   residual gap as TS (`db.user.update` then `revokeAllUserSessions`).

mod directory;
mod lifecycle;

use std::time::Duration;

use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgPool};

use crate::auth_bridge::AuthBridge;
use crate::config::Config;
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::model::Role;
use crate::session::AuthUser;

pub use directory::{
    AdminUserRow, AdminUsersPage, UserHit, list_users, search_users, set_system_role, set_user_quota,
    user_hit,
};
pub use lifecycle::{
    AccountDeleted, NewAccount, create_account, delete_account, reset_password, set_disabled,
    sign_out_everywhere,
};

/// Retries of a post-commit bridge call (§3), on top of the client's own connect retries.
pub const BRIDGE_RETRIES: u32 = 3;
/// Pause between post-commit bridge attempts.
const BRIDGE_RETRY_DELAY: Duration = Duration::from_millis(250);

/// A system role an admin can assign. `EDITOR` is a file-level share tier, never a system role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum SystemRole {
    /// Full control.
    Superadmin,
    /// Moderation and management.
    Admin,
    /// Read.
    Viewer,
    /// Read-only, capped.
    Guest,
}

impl From<SystemRole> for Role {
    fn from(role: SystemRole) -> Self {
        match role {
            SystemRole::Superadmin => Self::Superadmin,
            SystemRole::Admin => Self::Admin,
            SystemRole::Viewer => Self::Viewer,
            SystemRole::Guest => Self::Guest,
        }
    }
}

/// The account an admin action is aimed at.
struct Target {
    email: String,
    role: Role,
}

/// `loadTarget`: never the caller's own account, `404` when missing, superadmins only by
/// superadmins.
async fn load_target(db: &PgPool, actor: &AuthUser, user_id: &str) -> AppResult<Target> {
    if user_id == actor.id {
        return Err(AppError::bad_request("You cannot do this to your own account"));
    }
    let target = find_target(db, user_id)
        .await?
        .ok_or_else(|| AppError::not_found("User not found"))?;
    guard_superadmin(
        actor,
        target.role,
        "Only a superadmin can manage a superadmin account",
    )?;
    Ok(target)
}

async fn find_target(db: &PgPool, user_id: &str) -> AppResult<Option<Target>> {
    Ok(sqlx::query_as!(
        Target,
        r#"SELECT email, role AS "role: Role" FROM "user" WHERE id = $1"#,
        user_id
    )
    .fetch_optional(db)
    .await?)
}

/// `403` with `message` when `target_role` is SUPERADMIN and the caller is not.
fn guard_superadmin(actor: &AuthUser, target_role: Role, message: &'static str) -> AppResult<()> {
    if target_role == Role::Superadmin && actor.role != Role::Superadmin {
        return Err(AppError::forbidden(message));
    }
    Ok(())
}

/// Before a change that takes a superadmin's rights away or grants them: lock the active
/// superadmins and check that the caller is still one, so two of them acting on each other at
/// the same moment can never leave none. The second waits here and then finds itself demoted.
async fn lock_superadmins(tx: &mut PgConnection, actor: &AuthUser) -> AppResult<()> {
    let active = sqlx::query_scalar!(
        r#"SELECT id FROM "user" WHERE role = 'SUPERADMIN' AND "disabledAt" IS NULL ORDER BY id FOR UPDATE"#
    )
    .fetch_all(tx)
    .await?;
    if active.contains(&actor.id) {
        Ok(())
    } else {
        Err(AppError::forbidden("You are no longer a superadmin"))
    }
}

/// Which session operation a committed change still needs.
#[derive(Clone, Copy)]
enum SessionOp {
    Revoke,
    Refresh,
}

/// Run a post-commit bridge call with [`BRIDGE_RETRIES`] retries; a final failure is a `500`
/// carrying `retry_message`, so the admin knows the change stuck and what is still pending.
async fn sessions_after_commit(
    config: &Config,
    user_id: &str,
    op: SessionOp,
    retry_message: &'static str,
) -> AppResult<()> {
    let bridge = AuthBridge::from_config(config)?;
    let mut attempt = 0;
    loop {
        let result = match op {
            SessionOp::Revoke => bridge.revoke_sessions(user_id).await,
            SessionOp::Refresh => bridge.refresh_sessions(user_id).await,
        };
        match result {
            Ok(()) => return Ok(()),
            Err(err) if attempt < BRIDGE_RETRIES => {
                attempt += 1;
                tracing::warn!(error = ?err.source_error(), attempt, "auth bridge call failed, retrying");
                tokio::time::sleep(BRIDGE_RETRY_DELAY).await;
            }
            Err(err) => {
                tracing::error!(error = ?err.source_error(), user_id, "auth bridge call failed after retries");
                return Err(AppError::new(AppErrorCode::Internal, retry_message));
            }
        }
    }
}
