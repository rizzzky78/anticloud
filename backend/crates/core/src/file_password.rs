//! Per-file access passwords and unlock cookies (R4.2; port of `lib/file-password.ts`).
//!
//! Anyone below manage level (ADMIN) must unlock a password-protected file before its content
//! is served. Unlocking sets the `ac_file_<id>` cookie, an HMAC over the file id and the current
//! password hash, so changing or clearing the password revokes every outstanding unlock.
//! Hashing and the HMAC are the byte-compatible helpers of [`crate::crypto`]; this module adds
//! the policy. Cookies are passed in as plain values: reading and setting them is the HTTP
//! layer's job.

use std::collections::HashSet;

use secrecy::SecretString;
use sqlx::PgPool;

use crate::crypto;
use crate::error::{AppError, AppResult};
use crate::model::Role;

pub use crate::crypto::{
    hash_password as hash_file_password, unlock_cookie_name, unlock_cookie_value,
    verify_password as verify_file_password,
};

/// Shortest accepted file password, in Unicode code points (`FILE_PASSWORD_MIN`).
pub const FILE_PASSWORD_MIN: usize = 4;
/// Longest accepted file password, in Unicode code points (`FILE_PASSWORD_MAX`).
pub const FILE_PASSWORD_MAX: usize = 128;
/// Lifetime of an unlock cookie in seconds (`FILE_UNLOCK_MAX_AGE`, 12 hours).
pub const FILE_UNLOCK_MAX_AGE: u64 = 12 * 60 * 60;

/// Validate a new file password (`filePasswordSchema`): 4–128 code points, any characters.
pub fn validate_file_password(password: &str) -> AppResult<()> {
    let len = password.chars().count();
    if (FILE_PASSWORD_MIN..=FILE_PASSWORD_MAX).contains(&len) {
        Ok(())
    } else {
        Err(AppError::bad_request(format!(
            "Password must be {FILE_PASSWORD_MIN}-{FILE_PASSWORD_MAX} characters"
        )))
    }
}

/// Whether a caller already resolved to `level` must still enter the file's password before
/// its content may be served (`isFileLocked`). `unlock_cookie` is the value of the caller's
/// `ac_file_<id>` cookie, if any; it is compared in constant time.
#[must_use]
pub fn is_file_locked(
    file_id: &str,
    access_password_hash: Option<&str>,
    level: Role,
    unlock_cookie: Option<&str>,
    secret: &SecretString,
) -> bool {
    if access_password_hash.is_none() || level.at_least(Role::Admin) {
        return false;
    }
    let Some(actual) = unlock_cookie else {
        return true;
    };
    let expected = unlock_cookie_value(file_id, access_password_hash, secret);
    !crypto::constant_time_eq(actual.as_bytes(), expected.as_bytes())
}

/// Of the files in `cookies` (pairs of file id and that file's `ac_file_<id>` cookie), those the browser
/// has unlocked: a listing shows them as open.
pub async fn unlocked_files(
    db: &PgPool,
    secret: &SecretString,
    cookies: &[(String, String)],
) -> AppResult<HashSet<String>> {
    if cookies.is_empty() {
        return Ok(HashSet::new());
    }
    let ids: Vec<String> = cookies.iter().map(|(id, _)| id.clone()).collect();
    let rows = sqlx::query!(
        r#"SELECT id, "accessPasswordHash" AS access_password_hash FROM file WHERE id = ANY($1)"#,
        &ids
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .filter(|row| {
            let cookie = cookies
                .iter()
                .find(|(id, _)| *id == row.id)
                .map(|(_, value)| value.as_str());
            let hash = row.access_password_hash.as_deref();
            !is_file_locked(&row.id, hash, Role::Guest, cookie, secret)
        })
        .map(|row| row.id)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        secret: String,
        unlock_cookies: Vec<UnlockCookie>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct UnlockCookie {
        id: String,
        access_password_hash: Option<String>,
        value: String,
    }

    fn fixture() -> (Fixture, SecretString) {
        let fixture: Fixture = serde_json::from_str(include_str!("../../../fixtures/crypto.json")).unwrap();
        let secret = SecretString::from(fixture.secret.clone());
        (fixture, secret)
    }

    #[test]
    fn node_generated_unlock_cookies_unlock() {
        let (fx, secret) = fixture();
        let locked = fx
            .unlock_cookies
            .iter()
            .filter(|c| c.access_password_hash.is_some());
        let mut checked = 0;
        for case in locked {
            let hash = case.access_password_hash.as_deref();
            assert!(!is_file_locked(
                &case.id,
                hash,
                Role::Viewer,
                Some(&case.value),
                &secret
            ));
            assert!(is_file_locked(&case.id, hash, Role::Viewer, None, &secret));
            assert!(is_file_locked(
                &case.id,
                hash,
                Role::Editor,
                Some("forged"),
                &secret
            ));
            // Cookie of another file, or of the same file before a password change.
            assert!(is_file_locked(
                &case.id,
                Some("scrypt:other:hash"),
                Role::Viewer,
                Some(&case.value),
                &secret
            ));
            checked += 1;
        }
        assert!(checked > 0, "fixture has no password-protected file");
    }

    #[test]
    fn unprotected_files_and_admins_are_never_locked() {
        let secret = SecretString::from("x".repeat(32));
        assert!(!is_file_locked("f", None, Role::Guest, None, &secret));
        assert!(!is_file_locked(
            "f",
            Some("scrypt:a:b"),
            Role::Admin,
            None,
            &secret
        ));
        assert!(!is_file_locked(
            "f",
            Some("scrypt:a:b"),
            Role::Superadmin,
            None,
            &secret
        ));
        assert!(is_file_locked(
            "f",
            Some("scrypt:a:b"),
            Role::Guest,
            None,
            &secret
        ));
    }

    #[test]
    fn password_length_counts_code_points() {
        assert!(validate_file_password("abcd").is_ok());
        assert!(validate_file_password("🔐🔐🔐🔐").is_ok());
        assert!(validate_file_password("abc").is_err());
        assert!(validate_file_password(&"x".repeat(129)).is_err());
        assert_eq!(
            validate_file_password("").unwrap_err().message(),
            "Password must be 4-128 characters"
        );
    }
}
