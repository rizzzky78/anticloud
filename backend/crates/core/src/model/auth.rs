//! Better-Auth tables: `user`, `session`, `account`, `two_factor`, `verification`.
//!
//! Better-Auth owns writes to everything here except `user`'s RBAC, quota and lifecycle columns
//! (decision D1). Rust reads these rows; secret-bearing rows deliberately have no `Debug` so
//! they cannot reach a log line by accident (§7.8).

use sqlx::PgExecutor;

use super::{Role, Timestamp};
use crate::error::AppResult;

/// One `"user"` row (Better-Auth user plus the RBAC, quota and lifecycle extensions).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct User {
    /// cuid primary key.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Unique email (synthetic for username-only accounts).
    pub email: String,
    /// Whether Better-Auth verified the email.
    pub email_verified: bool,
    /// Public avatar URL.
    pub image: Option<String>,
    /// Unique, normalised username (Better-Auth username plugin).
    pub username: Option<String>,
    /// Username as typed by the user.
    pub display_username: Option<String>,
    /// System role.
    pub role: Role,
    /// Whether TOTP is enabled (Better-Auth two-factor plugin; nullable in the schema).
    pub two_factor_enabled: Option<bool>,
    /// Storage key of the uploaded avatar.
    pub avatar_key: Option<String>,
    /// Quota in bytes: `None` = deployment default, `Some(0)` = unlimited.
    pub storage_quota: Option<i64>,
    /// When the account was disabled.
    pub disabled_at: Option<Timestamp>,
    /// Why the account was disabled.
    pub disabled_reason: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl User {
    /// Load a user by id. Doubles as the compile-time schema guard for `"user"` (R1.3): it names
    /// every column, so a renamed, retyped or dropped column fails `cargo sqlx prepare`.
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, name, email, "emailVerified" AS email_verified, image, username,
                "displayUsername" AS display_username, role AS "role: Role",
                "twoFactorEnabled" AS two_factor_enabled, "avatarKey" AS avatar_key,
                "storageQuota" AS storage_quota, "disabledAt" AS disabled_at,
                "disabledReason" AS disabled_reason, "createdAt" AS created_at,
                "updatedAt" AS updated_at
            FROM "user" WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `session` row. Better-Auth keeps live sessions in Redis (`session:<token>`); this table is
/// its durable copy. No `Debug`: `token` is a bearer credential.
#[derive(Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Session {
    /// cuid primary key.
    pub id: String,
    /// Session token (secret).
    pub token: String,
    /// Expiry.
    pub expires_at: Timestamp,
    /// Client IP at sign-in.
    pub ip_address: Option<String>,
    /// Client user agent at sign-in.
    pub user_agent: Option<String>,
    /// Owning user.
    pub user_id: String,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl Session {
    /// Load a session by id; also the schema guard for `session` (see [`User::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, token, "expiresAt" AS expires_at, "ipAddress" AS ip_address,
                "userAgent" AS user_agent, "userId" AS user_id, "createdAt" AS created_at,
                "updatedAt" AS updated_at
            FROM session WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `account` row: a credential or OAuth link of a user. No `Debug`: it holds the password
/// hash and encrypted OAuth tokens.
#[derive(Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Account {
    /// cuid primary key.
    pub id: String,
    /// Provider-side account id.
    pub account_id: String,
    /// Provider (`credential`, `google`, ...).
    pub provider_id: String,
    /// Owning user.
    pub user_id: String,
    /// Encrypted OAuth access token (§6 OAuth tokens).
    pub access_token: Option<String>,
    /// Encrypted OAuth refresh token.
    pub refresh_token: Option<String>,
    /// OAuth id token.
    pub id_token: Option<String>,
    /// Access token expiry.
    pub access_token_expires_at: Option<Timestamp>,
    /// Refresh token expiry.
    pub refresh_token_expires_at: Option<Timestamp>,
    /// Granted OAuth scopes.
    pub scope: Option<String>,
    /// Better-Auth scrypt password hash (credential accounts only).
    pub password: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl Account {
    /// Load an account by id; also the schema guard for `account` (see [`User::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "accountId" AS account_id, "providerId" AS provider_id, "userId" AS user_id,
                "accessToken" AS access_token, "refreshToken" AS refresh_token, "idToken" AS id_token,
                "accessTokenExpiresAt" AS access_token_expires_at,
                "refreshTokenExpiresAt" AS refresh_token_expires_at, scope, password,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM account WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `two_factor` row. Managed by Better-Auth only; application code never reads the secret.
/// No `Debug`: it holds the TOTP secret and backup codes.
#[derive(Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct TwoFactor {
    /// cuid primary key.
    pub id: String,
    /// TOTP secret (encrypted by Better-Auth).
    pub secret: String,
    /// Backup codes (encrypted by Better-Auth).
    pub backup_codes: String,
    /// Owning user.
    pub user_id: String,
    /// Whether the enrolment was confirmed.
    pub verified: bool,
}

impl TwoFactor {
    /// Load a two-factor row by id; also the schema guard for `two_factor` (see [`User::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, secret, "backupCodes" AS backup_codes, "userId" AS user_id, verified
            FROM two_factor WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `verification` row (Better-Auth one-time values). No `Debug`: `value` is a secret.
#[derive(Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Verification {
    /// cuid primary key.
    pub id: String,
    /// What the value verifies (email, flow id, ...).
    pub identifier: String,
    /// The one-time value (secret).
    pub value: String,
    /// Expiry.
    pub expires_at: Timestamp,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl Verification {
    /// Load a verification by id; also the schema guard for `verification` (see [`User::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, identifier, value, "expiresAt" AS expires_at, "createdAt" AS created_at,
                "updatedAt" AS updated_at
            FROM verification WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}
