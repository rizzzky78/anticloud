//! Pieces shared by file grants, folder shares and the shared views: the share tiers a
//! manager may hand out, expiry parsing, the wire timestamp format and the search-epoch bump.

use std::collections::HashMap;
use std::hash::Hash;

use chrono::{DateTime, SecondsFormat, SubsecRound, Utc};
use serde::{Deserialize, Serialize};

use crate::access::AccessUser;
use crate::error::{AppError, AppResult};
use crate::model::{Role, Timestamp};
use crate::redis::{Namespace, RedisHandle, key};
use crate::session::AuthUser;

/// A share tier a manager can hand out (`shareRoleSchema`): viewer, editor or manager. System
/// roles (`SUPERADMIN`, `GUEST`) can never be granted on a file or folder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ShareRole {
    /// Read.
    Viewer,
    /// Read plus new versions, notes and tags.
    Editor,
    /// Manage: re-share, configure (shown as "Manager").
    Admin,
}

impl ShareRole {
    /// The stored role.
    #[must_use]
    pub const fn role(self) -> Role {
        match self {
            Self::Viewer => Role::Viewer,
            Self::Editor => Role::Editor,
            Self::Admin => Role::Admin,
        }
    }

    /// The label notifications use (`SHARE_LABEL`).
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Viewer => "Viewer",
            Self::Editor => "Editor",
            Self::Admin => "Manager",
        }
    }

    /// The wire / audit spelling (`VIEWER`, `EDITOR`, `ADMIN`).
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Viewer => "VIEWER",
            Self::Editor => "EDITOR",
            Self::Admin => "ADMIN",
        }
    }
}

/// A share to create or update: the tier and an optional expiry (ISO 8601, validated by the
/// service so every caller gets the same messages).
#[derive(Debug, Clone, Copy)]
pub struct ShareRequest<'a> {
    /// Tier to grant.
    pub role: ShareRole,
    /// Raw `expiresAt` input; `None` for a permanent share.
    pub expires_at: Option<&'a str>,
}

/// The access-layer view of a signed-in caller.
pub(crate) fn access_user(user: &AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: &user.id,
        role: user.role,
    }
}

/// Parse an optional share expiry (`z.iso.datetime().nullable().optional()` plus the
/// "must be in the future" refinement). Truncated to milliseconds like a JS `Date`, so the
/// stored value, the audit entry and the notification agree.
///
/// ponytail: accepts any RFC 3339 offset (zod accepts only `Z`); stricter parsing only if a
/// client ever relies on the rejection.
pub(crate) fn parse_share_expiry(input: Option<&str>) -> AppResult<Option<Timestamp>> {
    let Some(raw) = input else {
        return Ok(None);
    };
    let at = DateTime::parse_from_rfc3339(raw)
        .map_err(|_| AppError::bad_request("Invalid ISO datetime"))?
        .with_timezone(&Utc)
        .trunc_subsecs(3);
    if at <= Utc::now() {
        return Err(AppError::bad_request("Expiry must be in the future"));
    }
    Ok(Some(at.naive_utc()))
}

/// A stored UTC timestamp as JS `Date#toISOString()` (`2026-01-02T03:04:05.678Z`).
#[must_use]
pub(crate) fn iso(at: Timestamp) -> String {
    at.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// `invalidateUserSearchCache`: bump the global search epoch so every cached result set is
/// orphaned (grants change what a user may find).
///
/// ponytail: the one W3-D copy (groups use it too); W3-B adds `files::index::bump_search_epoch`,
/// switch both call sites to that at merge.
pub(crate) async fn bump_search_epoch(redis: &RedisHandle) -> AppResult<()> {
    let _: i64 = ::redis::AsyncCommands::incr(&mut redis.conn(), key(Namespace::Search, &[&"epoch"]), 1)
        .await
        .map_err(AppError::internal)?;
    Ok(())
}

/// Keep one entry per key at its highest role, in first-seen order (the TS `Map` + `RANK`
/// fold of the shared views). A later entry replaces an earlier one only when strictly higher.
pub(crate) fn highest_per_key<T, K, F>(entries: impl IntoIterator<Item = T>, key_of: F) -> Vec<T>
where
    K: Eq + Hash,
    F: Fn(&T) -> (K, Role),
{
    let mut index: HashMap<K, usize> = HashMap::new();
    let mut out: Vec<T> = Vec::new();
    for entry in entries {
        let (k, role) = key_of(&entry);
        if let Some(&at) = index.get(&k) {
            if role.rank() > key_of(&out[at]).1.rank() {
                out[at] = entry;
            }
        } else {
            index.insert(k, out.len());
            out.push(entry);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expiry_must_parse_and_lie_ahead() {
        assert_eq!(parse_share_expiry(None).unwrap(), None);
        assert_eq!(
            parse_share_expiry(Some("tomorrow")).unwrap_err().message(),
            "Invalid ISO datetime"
        );
        assert_eq!(
            parse_share_expiry(Some("2001-01-01T00:00:00Z"))
                .unwrap_err()
                .message(),
            "Expiry must be in the future"
        );
        let at = parse_share_expiry(Some("2999-01-02T03:04:05.678912Z"))
            .unwrap()
            .unwrap();
        assert_eq!(iso(at), "2999-01-02T03:04:05.678Z");
    }

    #[test]
    fn highest_role_wins_in_first_seen_order() {
        let rows = vec![
            ("a", Role::Viewer, 1),
            ("b", Role::Admin, 2),
            ("a", Role::Editor, 3),
            ("b", Role::Viewer, 4),
            ("a", Role::Editor, 5),
        ];
        let kept = highest_per_key(rows, |(k, role, _)| (*k, *role));
        assert_eq!(kept, vec![("a", Role::Editor, 3), ("b", Role::Admin, 2)]);
    }
}
