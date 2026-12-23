//! Wire shapes and input rules of the groups domain (`actions/groups.ts`).
//!
//! The DTOs serialise exactly like the TS interfaces (`GroupSummary`, `GroupDetail`,
//! `GroupMemberItem`, `FileGroupGrant`), so the R12 wrapper can hand them to the unchanged
//! components. The input rules are plain functions returning the zod messages, so the api's
//! `validator` checks and the services share one source of truth.

use chrono::{DateTime, NaiveDateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::model::{Role, Timestamp};

/// Longest group name, in UTF-16 units like zod's `.max(64)`.
const NAME_MAX: usize = 64;

/// Shortest group name (`.min(2)`).
const NAME_MIN: usize = 2;

/// Longest description (`.max(280)`).
const DESCRIPTION_MAX: usize = 280;

/// One group as listed (`GroupSummary`), seen from the caller.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupSummary {
    /// Group id.
    pub id: String,
    /// Unique name.
    pub name: String,
    /// Free-text description.
    pub description: Option<String>,
    /// Number of members.
    pub member_count: i64,
    /// The caller belongs to the group.
    pub is_member: bool,
    /// The caller manages the group.
    pub is_manager: bool,
}

/// One page of the group list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupsPage {
    /// Groups, alphabetical.
    pub groups: Vec<GroupSummary>,
    /// Pass as `cursor` for the next page; `null` on the last one.
    pub next_cursor: Option<String>,
}

/// One member of a group (`GroupMemberItem`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupMemberItem {
    /// Member's user id.
    pub user_id: String,
    /// Display name.
    pub name: String,
    /// Username.
    pub username: Option<String>,
    /// Email address.
    pub email: String,
    /// Avatar URL.
    pub image: Option<String>,
    /// Whether the member manages the group.
    pub is_manager: bool,
    /// Membership start, ISO-8601 with milliseconds (`toISOString()`).
    pub joined_at: String,
}

/// One group with its members (`GroupDetail extends GroupSummary`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupDetail {
    /// The summary fields, flattened like the TS `extends`.
    #[serde(flatten)]
    pub summary: GroupSummary,
    /// Managers first, then by join time.
    pub members: Vec<GroupMemberItem>,
    /// The caller may edit the group and its member list (system admin or manager).
    pub can_manage: bool,
}

/// Result of every group mutation (`{ groupId }`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupRef {
    /// The group acted on.
    pub group_id: String,
}

/// A live group share of a file (`FileGroupGrant`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileGroupGrant {
    /// Grant id.
    pub id: String,
    /// Grantee group.
    pub group_id: String,
    /// Group name.
    pub group_name: String,
    /// Members of the group.
    pub member_count: i64,
    /// Granted level.
    pub role: Role,
    /// Expiry, ISO-8601 with milliseconds.
    pub expires_at: Option<String>,
    /// Name of the user who granted it.
    pub granted_by: Option<String>,
}

/// Levels a file can be shared at with a group (`shareRoleSchema`): never `SUPERADMIN`, and
/// `GUEST` is a system tier only.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ShareRole {
    /// Read.
    Viewer,
    /// Read plus versions, notes and tags.
    Editor,
    /// Manage the file.
    Admin,
}

impl ShareRole {
    /// Label used in share notifications (`SHARE_LABEL`).
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Viewer => "Viewer",
            Self::Editor => "Editor",
            Self::Admin => "Manager",
        }
    }
}

impl From<ShareRole> for Role {
    fn from(role: ShareRole) -> Self {
        match role {
            ShareRole::Viewer => Self::Viewer,
            ShareRole::Editor => Self::Editor,
            ShareRole::Admin => Self::Admin,
        }
    }
}

/// Share a file with a group (`grantGroupRole` input after the path's file id).
#[derive(Debug, Clone, Copy)]
pub struct GroupGrantInput<'a> {
    /// Grantee group.
    pub group_id: &'a str,
    /// Level to grant.
    pub role: ShareRole,
    /// Optional ISO-8601 expiry, checked by [`parse_expiry`].
    pub expires_at: Option<&'a str>,
}

/// `string.length` of JS: UTF-16 code units, which is what zod's length checks count.
fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// A trimmed, length-checked group name (`groupNameSchema`).
pub fn group_name(raw: &str) -> AppResult<String> {
    let name = raw.trim();
    if js_len(name) < NAME_MIN {
        return Err(AppError::bad_request("Group name must be at least 2 characters"));
    }
    if js_len(name) > NAME_MAX {
        return Err(AppError::bad_request("Group name must be at most 64 characters"));
    }
    Ok(name.to_owned())
}

/// A trimmed description, `None` when absent or blank (`.trim().max(280)` then `v || null`).
pub fn group_description(raw: Option<&str>) -> AppResult<Option<String>> {
    let Some(description) = raw.map(str::trim) else {
        return Ok(None);
    };
    if js_len(description) > DESCRIPTION_MAX {
        return Err(AppError::bad_request(
            "Too big: expected string to have <=280 characters",
        ));
    }
    Ok((!description.is_empty()).then(|| description.to_owned()))
}

/// A share expiry: `None` stays `None`, anything else must be an ISO-8601 instant in the future
/// (`z.iso.datetime().refine(future)`).
///
/// ponytail: RFC 3339 also accepts `+hh:mm` offsets, which zod's default rejects; both name the
/// same instant, so the looser parse is harmless.
pub fn parse_expiry(raw: Option<&str>) -> AppResult<Option<Timestamp>> {
    parse_expiry_at(raw, Utc::now())
}

/// [`parse_expiry`] against a given clock.
fn parse_expiry_at(raw: Option<&str>, now: DateTime<Utc>) -> AppResult<Option<Timestamp>> {
    let Some(raw) = raw else { return Ok(None) };
    let at = DateTime::parse_from_rfc3339(raw)
        .map_err(|_| AppError::bad_request("Invalid ISO datetime"))?
        .with_timezone(&Utc);
    if at <= now {
        return Err(AppError::bad_request("Expiry must be in the future"));
    }
    Ok(Some(at.naive_utc()))
}

/// `Date#toISOString()` of a stored UTC timestamp (always three fraction digits).
pub(crate) fn iso(at: NaiveDateTime) -> String {
    at.and_utc().to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "test code")]

    use chrono::Duration;

    use super::*;

    #[test]
    fn names_are_trimmed_and_bounded_in_utf16_units() {
        assert_eq!(group_name("  Ops  ").unwrap(), "Ops");
        assert_eq!(
            group_name(" a ").unwrap_err().message(),
            "Group name must be at least 2 characters"
        );
        assert_eq!(group_name(&"x".repeat(64)).unwrap().len(), 64);
        assert_eq!(
            group_name(&"x".repeat(65)).unwrap_err().message(),
            "Group name must be at most 64 characters"
        );
        // 32 astral characters are 64 UTF-16 units: allowed; one more is not.
        assert!(group_name(&"😀".repeat(32)).is_ok());
        assert!(group_name(&"😀".repeat(33)).is_err());
    }

    #[test]
    fn blank_descriptions_become_null() {
        assert_eq!(group_description(None).unwrap(), None);
        assert_eq!(group_description(Some("   ")).unwrap(), None);
        assert_eq!(group_description(Some(" hi ")).unwrap().as_deref(), Some("hi"));
        assert!(group_description(Some(&"x".repeat(281))).is_err());
    }

    #[test]
    fn expiry_must_parse_and_lie_in_the_future() {
        let now = Utc::now();
        assert_eq!(parse_expiry_at(None, now).unwrap(), None);
        let later = (now + Duration::hours(1)).to_rfc3339_opts(SecondsFormat::Millis, true);
        assert!(parse_expiry_at(Some(&later), now).unwrap().is_some());
        let earlier = (now - Duration::hours(1)).to_rfc3339_opts(SecondsFormat::Millis, true);
        assert_eq!(
            parse_expiry_at(Some(&earlier), now).unwrap_err().message(),
            "Expiry must be in the future"
        );
        assert_eq!(
            parse_expiry_at(Some("tomorrow"), now).unwrap_err().message(),
            "Invalid ISO datetime"
        );
    }

    #[test]
    fn timestamps_render_like_to_iso_string() {
        let at = DateTime::parse_from_rfc3339("2026-12-18T00:57:41Z")
            .unwrap()
            .naive_utc();
        assert_eq!(iso(at), "2026-12-18T00:57:41.000Z");
    }

    #[test]
    fn share_labels_match_ts() {
        assert_eq!(ShareRole::Admin.label(), "Manager");
        assert_eq!(Role::from(ShareRole::Editor), Role::Editor);
    }
}
