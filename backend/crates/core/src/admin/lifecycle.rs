//! Account create, disable/enable, sign out everywhere, reset password and delete
//! (`actions/admin-users.ts`, R8.1).

use chrono::Utc;
use secrecy::SecretString;
use serde::Serialize;
use serde_json::json;

use super::{
    SessionOp, SystemRole, find_target, guard_superadmin, load_target, lock_superadmins,
    sessions_after_commit,
};
use crate::access;
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::auth_bridge::AuthBridge;
use crate::ctx::Ctx;
use crate::drive;
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::Role;
use crate::paths::{js_trim, utf16_len};
use crate::quota::bust_storage_usage;
use crate::search::invalidate_user_search_cache;
use crate::session::AuthUser;
use crate::share_links::{Issues, is_email};

/// Shortest account password (`PASSWORD_MIN_LENGTH`, `lib/password-policy.ts`).
pub const PASSWORD_MIN_LENGTH: usize = 12;
/// Longest account password (`PASSWORD_MAX_LENGTH`).
pub const PASSWORD_MAX_LENGTH: usize = 128;
/// Longest disable reason.
const REASON_MAX: usize = 280;

/// A new account as an admin submits it (`createSchema`), before validation.
#[derive(Debug)]
pub struct NewAccount {
    /// Display name, 1-100 characters after trimming.
    pub name: String,
    /// Email address, stored lower-cased.
    pub email: String,
    /// Optional username: 3-30 of `a-z 0-9 _ .` after trimming and lower-casing.
    pub username: Option<String>,
    /// Initial password, 12-128 characters.
    pub password: SecretString,
    /// System role, `VIEWER` when absent.
    pub role: Option<SystemRole>,
}

/// Result of [`delete_account`].
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AccountDeleted {
    /// The deleted account.
    pub user_id: String,
    /// Files handed to the transfer recipient.
    pub files_transferred: u64,
    /// Folders handed to the transfer recipient.
    pub folders_transferred: u64,
}

fn too_big(max: usize) -> String {
    format!("Too big: expected string to have <={max} characters")
}

fn check_password(issues: &mut Issues, password: &SecretString) {
    let len = utf16_len(secrecy::ExposeSecret::expose_secret(password));
    if len < PASSWORD_MIN_LENGTH {
        issues.push(format!(
            "Password must be at least {PASSWORD_MIN_LENGTH} characters"
        ));
    }
    if len > PASSWORD_MAX_LENGTH {
        issues.push(too_big(PASSWORD_MAX_LENGTH));
    }
}

/// Validated, normalised [`NewAccount`] fields.
struct CleanAccount {
    name: String,
    email: String,
    username: Option<String>,
    role: Role,
}

fn validate_account(input: &NewAccount) -> AppResult<CleanAccount> {
    let mut issues = Issues::default();
    let name = js_trim(&input.name).to_owned();
    if name.is_empty() {
        issues.push("Name is required");
    } else if utf16_len(&name) > 100 {
        issues.push(too_big(100));
    }
    if !is_email(&input.email.to_ascii_lowercase()) {
        issues.push("Enter a valid email");
    }
    if utf16_len(&input.email) > 254 {
        issues.push(too_big(254));
    }
    let username = input.username.as_deref().map(js_trim);
    let username = match username {
        Some(raw) if utf16_len(raw) > 30 => {
            issues.push(too_big(30));
            None
        }
        Some(raw) if !raw.is_empty() => {
            let lowered = raw.to_lowercase();
            let ok = (3..=30).contains(&lowered.len())
                && lowered
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'.');
            if !ok {
                issues.push("Username: 3–30 letters, numbers, dots or underscores");
            }
            Some(lowered)
        }
        _ => None,
    };
    check_password(&mut issues, &input.password);
    issues.finish()?;
    Ok(CleanAccount {
        name,
        email: input.email.to_lowercase(),
        username,
        role: input.role.map_or(Role::Viewer, Role::from),
    })
}

/// Create an account with an initial password (`createUserAccount`). The hash comes from the
/// bridge before the transaction, so a bridge outage writes nothing. Returns the new user id.
pub async fn create_account(ctx: &Ctx, actor: &AuthUser, ip: &str, input: NewAccount) -> AppResult<String> {
    let account = validate_account(&input)?;
    if account.role == Role::Superadmin && actor.role != Role::Superadmin {
        return Err(AppError::forbidden("Only a superadmin can create a superadmin"));
    }
    let clash = sqlx::query_scalar!(
        r#"SELECT email FROM "user" WHERE email = $1 OR ($2::text IS NOT NULL AND username = $2) LIMIT 1"#,
        account.email,
        account.username,
    )
    .fetch_optional(&ctx.db)
    .await?;
    if let Some(email) = clash {
        return Err(AppError::conflict(if email == account.email {
            "Email is already in use"
        } else {
            "Username is already taken"
        }));
    }

    let hash = AuthBridge::from_config(&ctx.config)?
        .hash_password(&input.password)
        .await?;
    let user_id = new_cuid();
    let now = Utc::now().naive_utc();
    let mut tx = ctx.db.begin().await?;
    sqlx::query!(
        r#"INSERT INTO "user" (id, name, email, "emailVerified", username, "displayUsername", role, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, TRUE, $4, $4, $5, $6, $6)"#,
        user_id,
        account.name,
        account.email,
        account.username,
        account.role as Role,
        now,
    )
    .execute(&mut *tx)
    .await?;
    insert_credential(&mut tx, &user_id, &hash).await?;
    tx.commit().await?;

    let entry = AuditEntry::new(AuditAction::UserCreate)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, &user_id)
        .metadata(json!({ "email": account.email, "role": account.role }));
    record(&ctx.db, entry).await;
    Ok(user_id)
}

/// The credential `account` row Better-Auth signs in against (`accountId = userId`).
async fn insert_credential(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: &str,
    hash: &str,
) -> AppResult<()> {
    let now = Utc::now().naive_utc();
    sqlx::query!(
        r#"INSERT INTO account (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
           VALUES ($1, $2, 'credential', $2, $3, $4, $4)"#,
        new_cuid(),
        user_id,
        hash,
        now,
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Disable (block sign-in, revoke every session) or re-enable an account (`setUserDisabled`).
/// The change commits first; sessions are revoked (or refreshed) after, per §3.
pub async fn set_disabled(
    ctx: &Ctx,
    actor: &AuthUser,
    ip: &str,
    user_id: &str,
    disabled: bool,
    reason: Option<&str>,
) -> AppResult<()> {
    let reason = reason.map(js_trim);
    if reason.is_some_and(|r| utf16_len(r) > REASON_MAX) {
        return Err(AppError::bad_request(too_big(REASON_MAX)));
    }
    let reason = reason.filter(|r| !r.is_empty());
    let target = load_target(&ctx.db, actor, user_id).await?;

    let now = Utc::now().naive_utc();
    let (disabled_at, stored_reason) = if disabled {
        (Some(now), reason)
    } else {
        (None, None)
    };
    let mut tx = ctx.db.begin().await?;
    if target.role == Role::Superadmin {
        lock_superadmins(&mut tx, actor).await?;
    }
    sqlx::query!(
        r#"UPDATE "user" SET "disabledAt" = $2, "disabledReason" = $3, "updatedAt" = $4 WHERE id = $1"#,
        user_id,
        disabled_at,
        stored_reason,
        now,
    )
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    access::invalidate(&ctx.redis, Some(user_id), None).await?;

    let (action, metadata) = if disabled {
        (AuditAction::UserDisable, json!({ "reason": reason }))
    } else {
        (AuditAction::UserEnable, json!({}))
    };
    let entry = AuditEntry::new(action)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, user_id)
        .metadata(metadata);
    record(&ctx.db, entry).await;

    if disabled {
        let message = "Account disabled; sessions not yet revoked, retry";
        sessions_after_commit(&ctx.config, user_id, SessionOp::Revoke, message).await
    } else {
        let message = "Account enabled; sessions not yet refreshed, retry";
        sessions_after_commit(&ctx.config, user_id, SessionOp::Refresh, message).await
    }
}

/// Sign a user out of every device (`signOutUserEverywhere`).
///
/// Unlike TS, an id that no longer exists is not a `404`: it is how an admin finishes a delete
/// whose post-commit revocation failed (Better-Auth still holds that user's Redis sessions).
pub async fn sign_out_everywhere(ctx: &Ctx, actor: &AuthUser, ip: &str, user_id: &str) -> AppResult<()> {
    if user_id == actor.id {
        return Err(AppError::bad_request("You cannot do this to your own account"));
    }
    if let Some(target) = find_target(&ctx.db, user_id).await? {
        guard_superadmin(
            actor,
            target.role,
            "Only a superadmin can manage a superadmin account",
        )?;
    }
    let message = "Sessions not yet revoked, retry";
    sessions_after_commit(&ctx.config, user_id, SessionOp::Revoke, message).await?;
    let entry = AuditEntry::new(AuditAction::UserRevokeSessions)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, user_id);
    record(&ctx.db, entry).await;
    Ok(())
}

/// Set a new password and sign the user out everywhere (`resetUserPassword`). The hash is
/// fetched before any write; the revocation runs after the commit, per §3.
pub async fn reset_password(
    ctx: &Ctx,
    actor: &AuthUser,
    ip: &str,
    user_id: &str,
    password: &SecretString,
) -> AppResult<()> {
    let mut issues = Issues::default();
    check_password(&mut issues, password);
    issues.finish()?;
    load_target(&ctx.db, actor, user_id).await?;

    let hash = AuthBridge::from_config(&ctx.config)?
        .hash_password(password)
        .await?;
    let mut tx = ctx.db.begin().await?;
    let updated = sqlx::query!(
        r#"UPDATE account SET password = $2, "updatedAt" = $3
           WHERE id = (SELECT id FROM account WHERE "userId" = $1 AND "providerId" = 'credential' LIMIT 1)"#,
        user_id,
        hash,
        Utc::now().naive_utc(),
    )
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        insert_credential(&mut tx, user_id, &hash).await?;
    }
    tx.commit().await?;

    let entry = AuditEntry::new(AuditAction::UserResetPassword)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, user_id);
    record(&ctx.db, entry).await;
    let message = "Password reset; sessions not yet revoked, sign the user out";
    sessions_after_commit(&ctx.config, user_id, SessionOp::Revoke, message).await
}

/// Delete an account (`deleteUserAccount`), first handing its files and folders to
/// `transfer_to` when given; otherwise they stay unowned (the FKs set `ownerId` to `NULL`).
/// Phase 22.3: the recipient's explicit grants on files it now owns are dropped as redundant.
/// Sessions are revoked after the commit, per §3. The Google Drive copies the account made are
/// deleted too, best-effort: nobody could remove them from here afterwards.
pub async fn delete_account(
    ctx: &Ctx,
    actor: &AuthUser,
    ip: &str,
    user_id: &str,
    transfer_to: Option<&str>,
) -> AppResult<AccountDeleted> {
    if transfer_to == Some("") {
        return Err(AppError::bad_request(
            "Too small: expected string to have >=1 characters",
        ));
    }
    let target = load_target(&ctx.db, actor, user_id).await?;
    if let Some(recipient) = transfer_to {
        check_recipient(ctx, user_id, recipient).await?;
    }

    /* The Google grant and the links go with the account, so the copies must go first. */
    let (copies_removed, copies_failed) = drive::service::remove_account_copies(ctx, user_id).await?;
    let superadmin = (target.role == Role::Superadmin).then_some(actor);
    let (files, folders) = transfer_and_delete(ctx, superadmin, user_id, transfer_to).await?;
    access::invalidate(&ctx.redis, None, None).await?;
    invalidate_user_search_cache(&ctx.redis).await?;
    bust_storage_usage(&ctx.redis, [Some(user_id), transfer_to]).await;

    let entry = AuditEntry::new(AuditAction::UserDelete)
        .actor(&actor.id)
        .ip(ip)
        .target(AuditTarget::User, user_id)
        .metadata(json!({
            "email": target.email,
            "transferToUserId": transfer_to,
            "filesTransferred": files,
            "foldersTransferred": folders,
            "driveCopiesRemoved": copies_removed,
            "driveCopiesFailed": copies_failed,
        }));
    record(&ctx.db, entry).await;

    let message = "Account deleted; sessions not yet revoked, sign the user out";
    sessions_after_commit(&ctx.config, user_id, SessionOp::Revoke, message).await?;
    Ok(AccountDeleted {
        user_id: user_id.to_owned(),
        files_transferred: files,
        folders_transferred: folders,
    })
}

async fn check_recipient(ctx: &Ctx, user_id: &str, recipient: &str) -> AppResult<()> {
    if recipient == user_id {
        return Err(AppError::bad_request("Choose a different user"));
    }
    let disabled = sqlx::query_scalar!(
        r#"SELECT "disabledAt" IS NOT NULL AS "disabled!" FROM "user" WHERE id = $1"#,
        recipient
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(|| AppError::not_found("Transfer recipient not found"))?;
    if disabled {
        return Err(AppError::bad_request("Transfer recipient is disabled"));
    }
    Ok(())
}

/// One transaction: move ownership, drop the recipient's redundant grants, delete the row.
/// `superadmin` is the caller when the account to delete is a superadmin's.
async fn transfer_and_delete(
    ctx: &Ctx,
    superadmin: Option<&AuthUser>,
    user_id: &str,
    transfer_to: Option<&str>,
) -> AppResult<(u64, u64)> {
    let mut tx = ctx.db.begin().await?;
    if let Some(actor) = superadmin {
        lock_superadmins(&mut tx, actor).await?;
    }
    let (mut files, mut folders) = (0, 0);
    if let Some(recipient) = transfer_to {
        let now = Utc::now().naive_utc();
        files = sqlx::query!(
            r#"UPDATE file SET "ownerId" = $2, "updatedAt" = $3 WHERE "ownerId" = $1"#,
            user_id,
            recipient,
            now,
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();
        folders = sqlx::query!(
            r#"UPDATE folder SET "ownerId" = $2, "updatedAt" = $3 WHERE "ownerId" = $1"#,
            user_id,
            recipient,
            now,
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();
        sqlx::query!(
            r#"DELETE FROM file_permission p USING file f
               WHERE p."fileId" = f.id AND p."userId" = $1 AND f."ownerId" = $1"#,
            recipient,
        )
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query!(r#"DELETE FROM "user" WHERE id = $1"#, user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((files, folders))
}
