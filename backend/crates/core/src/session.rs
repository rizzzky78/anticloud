//! Better-Auth session verification: signed cookie plus Redis secondary storage (R2.1).
//!
//! Mirrors `lib/auth-context.ts#getCurrentUser`: the signed `session_token` cookie names a
//! token, Better-Auth's secondary storage holds `session:<token>` → `{ session, user }`, the
//! session must not be expired and the user must not be disabled. The `session_data` cookie
//! cache is ignored, so role changes and sign-outs apply on the next request. Rust only reads
//! `session:*`; Better-Auth (Next.js) keeps writing and sliding it.

use ::redis::AsyncCommands as _;
use chrono::{DateTime, Utc};
use secrecy::SecretString;
use serde::Deserialize;

use crate::crypto::{SECURE_SESSION_COOKIE, SESSION_COOKIE, verify_session_cookie};
use crate::error::{AppError, AppResult};
use crate::model::Role;
use crate::redis::{Namespace, RedisHandle, key};

/// The signed-in caller.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthUser {
    /// `user.id`.
    pub id: String,
    /// System role (`VIEWER` when the record has none, Better-Auth's default).
    pub role: Role,
    /// Display name.
    pub name: String,
    /// Email address.
    pub email: String,
    /// Username (username plugin).
    pub username: Option<String>,
    /// Avatar URL.
    pub image: Option<String>,
    /// `session.id`.
    pub session_id: String,
}

/// The parts of Better-Auth's stored record that authorization needs. Unknown fields are
/// ignored, so additions in Better-Auth do not break parsing.
#[derive(Deserialize)]
struct StoredSession {
    session: SessionPart,
    user: UserPart,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionPart {
    id: String,
    expires_at: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserPart {
    id: String,
    name: String,
    email: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    role: Option<Role>,
    #[serde(default)]
    disabled_at: Option<String>,
}

/// Value of the first cookie named `name` in a `Cookie` header, parsed like better-call's
/// `parseCookies` (first occurrence wins, surrounding double quotes dropped). Percent-decoding
/// happens in [`verify_session_cookie`].
pub(crate) fn cookie_value<'a>(header: &'a str, name: &str) -> Option<&'a str> {
    header.split(';').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        if k.trim() != name {
            return None;
        }
        let v = v.trim();
        Some(
            v.strip_prefix('"')
                .and_then(|inner| inner.strip_suffix('"'))
                .unwrap_or(v),
        )
    })
}

/// The verified session token from a `Cookie` header, trying the `__Secure-` cookie first
/// and then the plain one, so HTTPS and plain-HTTP deployments both work.
#[must_use]
pub fn session_token(cookie_header: &str, secret: &SecretString) -> Option<String> {
    [SECURE_SESSION_COOKIE, SESSION_COOKIE]
        .into_iter()
        .filter_map(|name| cookie_value(cookie_header, name))
        .find_map(|value| verify_session_cookie(value, secret))
}

/// Interpret a stored record: `None` when it is unreadable, expired or the user is disabled.
fn auth_user_from_record(record: &str, now: DateTime<Utc>) -> Option<AuthUser> {
    let stored: StoredSession = serde_json::from_str(record).ok()?;
    if stored.session.expires_at <= now {
        return None;
    }
    if stored.user.disabled_at.is_some_and(|d| !d.is_empty()) {
        return None;
    }
    Some(AuthUser {
        id: stored.user.id,
        role: stored.user.role.unwrap_or(Role::Viewer),
        name: stored.user.name,
        email: stored.user.email,
        username: stored.user.username,
        image: stored.user.image,
        session_id: stored.session.id,
    })
}

/// Resolve the caller from a `Cookie` header (`getCurrentUser`).
///
/// `Ok(None)` means "not signed in": no or badly signed cookie, no stored session, an
/// unreadable record, an expired session or a disabled user. Only a Redis failure is an
/// error, because guessing "signed out" during an outage would hide it.
#[tracing::instrument(skip_all)]
pub async fn current_user(
    redis: &RedisHandle,
    secret: &SecretString,
    cookie_header: &str,
) -> AppResult<Option<AuthUser>> {
    let Some(token) = session_token(cookie_header, secret) else {
        return Ok(None);
    };
    // Bound first: the `&dyn Display` parts must not live across the await (Send).
    let session_key = key(Namespace::Session, &[&token]);
    let record: Option<String> = redis.conn().get(session_key).await.map_err(AppError::internal)?;
    Ok(record.and_then(|r| auth_user_from_record(&r, Utc::now())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::sign_session_cookie;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fixture {
        secret: String,
        cookie_value: String,
        token: String,
        record: String,
    }

    fn fixture() -> Fixture {
        serde_json::from_str(include_str!("../../../fixtures/session.json")).unwrap()
    }

    fn record_with(record: &str, edit: impl FnOnce(&mut serde_json::Value)) -> String {
        let mut value: serde_json::Value = serde_json::from_str(record).unwrap();
        edit(&mut value);
        value.to_string()
    }

    #[test]
    fn fixture_cookie_verifies_under_both_names() {
        let fx = fixture();
        let secret = SecretString::from(fx.secret.clone());
        for name in [SESSION_COOKIE, SECURE_SESSION_COOKIE] {
            let header = format!("theme=dark; {name}={}; other=1", fx.cookie_value);
            assert_eq!(
                session_token(&header, &secret).as_deref(),
                Some(fx.token.as_str())
            );
        }
        let quoted = format!("{SESSION_COOKIE}=\"{}\"", fx.cookie_value);
        assert_eq!(
            session_token(&quoted, &secret).as_deref(),
            Some(fx.token.as_str())
        );
        assert_eq!(session_token("theme=dark", &secret), None);
    }

    #[test]
    fn a_bad_secure_cookie_falls_back_to_the_plain_one() {
        let fx = fixture();
        let secret = SecretString::from(fx.secret.clone());
        let header = format!(
            "{SECURE_SESSION_COOKIE}=forged.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA%3D; {SESSION_COOKIE}={}",
            fx.cookie_value
        );
        assert_eq!(
            session_token(&header, &secret).as_deref(),
            Some(fx.token.as_str())
        );
        assert_eq!(sign_session_cookie(&fx.token, &secret), fx.cookie_value);
    }

    #[test]
    fn better_auth_record_maps_to_auth_user() {
        let fx = fixture();
        let issued: DateTime<Utc> = "2026-12-18T00:57:41.043Z".parse().unwrap();
        let user = auth_user_from_record(&fx.record, issued).unwrap();
        assert_eq!(user.role, Role::Viewer);
        assert_eq!(user.name, "Jane Doe");
        assert_eq!(user.email, "jane.doe@example.com");
        assert_eq!(user.username.as_deref(), Some("jane"));
        assert_eq!(user.image, None);
        assert_eq!(user.id, "StL5bxPjWoQrGOjUUG12efovZWHJ4AO6");
        assert_eq!(user.session_id, "w5WCqXZ4xRqQhsNLSAOlRMvq6d5Go4VB");
    }

    #[test]
    fn expired_disabled_and_garbled_records_are_rejected() {
        let fx = fixture();
        let issued: DateTime<Utc> = "2026-12-18T00:57:41.043Z".parse().unwrap();
        let after_expiry: DateTime<Utc> = "2026-12-25T00:57:41.043Z".parse().unwrap();
        assert!(auth_user_from_record(&fx.record, after_expiry).is_none());

        let disabled = record_with(&fx.record, |v| {
            v["user"]["disabledAt"] = "2026-12-18T01:00:00.000Z".into();
        });
        assert!(auth_user_from_record(&disabled, issued).is_none());

        let null_disabled = record_with(&fx.record, |v| v["user"]["disabledAt"] = serde_json::Value::Null);
        assert!(auth_user_from_record(&null_disabled, issued).is_some());

        let admin = record_with(&fx.record, |v| v["user"]["role"] = "ADMIN".into());
        assert_eq!(auth_user_from_record(&admin, issued).unwrap().role, Role::Admin);
        let no_role = record_with(&fx.record, |v| {
            v["user"].as_object_mut().unwrap().remove("role");
        });
        assert_eq!(
            auth_user_from_record(&no_role, issued).unwrap().role,
            Role::Viewer
        );
        let bad_role = record_with(&fx.record, |v| v["user"]["role"] = "ROOT".into());
        assert!(auth_user_from_record(&bad_role, issued).is_none());

        assert!(auth_user_from_record("not json", issued).is_none());
    }
}
