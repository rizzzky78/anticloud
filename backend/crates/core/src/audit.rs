//! Audit log write path (R6.1; port of `lib/audit.ts#recordAudit`). The read path is R6.7.
//!
//! Every service records its security-relevant mutations here. Rows are byte-compatible with
//! what the TS code writes, so the admin audit console reads both stacks' rows the same way:
//! `action` is the dotted name, `targetType` one of a small fixed set, `metadata` JSON (`{}` when
//! there is none), `ip` the trusted client address or `NULL`.
//!
//! Differences from TS, both deliberate:
//! - TS resolves a missing `actorId` / `ip` from the ambient request (`getCurrentUser`,
//!   `getClientIp`). Rust has no ambient request, so call sites pass both explicitly: the
//!   `AuthUser` id and the `ClientIp` value. `None` is for system actors (worker jobs).
//! - The action and target type are closed enums ([`AuditAction`], [`AuditTarget`]) instead of
//!   free strings, so a typo is a compile error and the R6.7 filters can list every action.
//!   The variants mirror the 76 `recordAudit` call sites in `lib/*`, `actions/*` and `app/api/*`
//!   (the auth-side ones in `lib/auth.ts` stay in Next.js, decision D1).

use chrono::Utc;
use serde_json::Value;
use sqlx::PgPool;

use crate::error::AppResult;
use crate::ids::new_cuid;

/// Declares [`AuditAction`] with its wire names in one place, so the enum, `as_str` and `ALL`
/// can never drift apart.
macro_rules! audit_actions {
    ($($variant:ident => $name:literal,)+) => {
        /// Every audit action the services record. The wire name ([`AuditAction::as_str`]) is
        /// the exact string the TS code writes to `audit_log.action`.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
        pub enum AuditAction {
            $(
                #[doc = concat!("`", $name, "`")]
                $variant,
            )+
        }

        impl AuditAction {
            /// Every action, in declaration order (for the R6.7 action filter).
            pub const ALL: &'static [Self] = &[$(Self::$variant,)+];

            /// The `audit_log.action` value.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self {
                    $(Self::$variant => $name,)+
                }
            }
        }
    };
}

audit_actions! {
    AccountAvatarRemove => "account.avatar_remove",
    AccountAvatarUpdate => "account.avatar_update",
    DriveDisconnect => "drive.disconnect",
    DriveLink => "drive.link",
    DriveSharing => "drive.sharing",
    DriveUnlink => "drive.unlink",
    FileBulkDownload => "file.bulk_download",
    FileCompress => "file.compress",
    FileDownload => "file.download",
    FileGenerateToken => "file.generate_token",
    FileHardDelete => "file.hard_delete",
    FileMove => "file.move",
    FilePasswordClear => "file.password_clear",
    FilePasswordSet => "file.password_set",
    FilePermanentUrlServe => "file.permanent_url_serve",
    FilePromoteDerivative => "file.promote_derivative",
    FileRecover => "file.recover",
    FileRename => "file.rename",
    FileReplace => "file.replace",
    FileRestore => "file.restore",
    FileRevokeToken => "file.revoke_token",
    FileScanInfected => "file.scan.infected",
    FileScanReleased => "file.scan.released",
    FileScanRescan => "file.scan.rescan",
    FileScanRescanFailed => "file.scan.rescan_failed",
    FileSetMentionRestricted => "file.set_mention_restricted",
    FileSetReadonly => "file.set_readonly",
    FileSetTtl => "file.set_ttl",
    FileSoftDelete => "file.soft_delete",
    FileUnlockFailed => "file.unlock_failed",
    FileUpload => "file.upload",
    FileVersionDelete => "file.version_delete",
    FileVersionDownload => "file.version_download",
    FileVersionRestore => "file.version_restore",
    FileVisibility => "file.visibility",
    FolderConfigure => "folder.configure",
    FolderCreate => "folder.create",
    FolderDelete => "folder.delete",
    FolderMove => "folder.move",
    FolderRename => "folder.rename",
    FolderShare => "folder.share",
    FolderUnshare => "folder.unshare",
    GroupCreate => "group.create",
    GroupDelete => "group.delete",
    GroupLeave => "group.leave",
    GroupMemberAdd => "group.member_add",
    GroupMemberManager => "group.member_manager",
    GroupMemberRemove => "group.member_remove",
    GroupUpdate => "group.update",
    JobRetry => "job.retry",
    MentionAdd => "mention.add",
    MentionRemove => "mention.remove",
    NoteSave => "note.save",
    RoleGrantFile => "role.grant_file",
    RoleGrantGroup => "role.grant_group",
    RoleLeaveFile => "role.leave_file",
    RoleRevokeFile => "role.revoke_file",
    RoleRevokeGroup => "role.revoke_group",
    RoleSetSystem => "role.set_system",
    ShareLinkCreate => "share_link.create",
    ShareLinkDownload => "share_link.download",
    ShareLinkDownloadZip => "share_link.download_zip",
    ShareLinkOtpFailed => "share_link.otp_failed",
    ShareLinkRegenerate => "share_link.regenerate",
    ShareLinkRevoke => "share_link.revoke",
    ShareLinkUnlockFailed => "share_link.unlock_failed",
    ShareLinkUpdate => "share_link.update",
    ShareLinkUpload => "share_link.upload",
    TagAdd => "tag.add",
    TagRemove => "tag.remove",
    UserCreate => "user.create",
    UserDelete => "user.delete",
    UserDisable => "user.disable",
    UserEnable => "user.enable",
    UserResetPassword => "user.reset_password",
    UserRevokeSessions => "user.revoke_sessions",
    UserSetQuota => "user.set_quota",
}

/// What an audit entry is about (`audit_log.targetType`), the values TS writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AuditTarget {
    /// `file` (`targetId` = file id).
    File,
    /// `folder` (`targetId` = folder path).
    Folder,
    /// `user` (`targetId` = user id).
    User,
    /// `group` (`targetId` = group id).
    Group,
    /// `job` (`targetId` = job id).
    Job,
    /// `bulk` (multi-file download; ids in metadata).
    Bulk,
}

impl AuditTarget {
    /// The `audit_log.targetType` value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Folder => "folder",
            Self::User => "user",
            Self::Group => "group",
            Self::Job => "job",
            Self::Bulk => "bulk",
        }
    }
}

/// One audit entry, the Rust form of `AuditOptions`.
///
/// `metadata` is stored as given (`None` and JSON `null` become `{}`, as `metadata || {}` does),
/// so call sites must keep it to what TS records: ids, names, old/new values. Never passwords,
/// tokens, OTPs or file contents.
#[derive(Debug, Clone)]
pub struct AuditEntry<'a> {
    /// Acting user; `None` for system actors (worker jobs, cron).
    pub actor_id: Option<&'a str>,
    /// What happened.
    pub action: AuditAction,
    /// Kind of the target, if any.
    pub target: Option<AuditTarget>,
    /// Target id (file id, folder path, user id, ...).
    pub target_id: Option<&'a str>,
    /// Trusted client address (`ClientIp`); `"unknown"` and empty are stored as `NULL`.
    pub ip: Option<&'a str>,
    /// Structured details.
    pub metadata: Option<Value>,
}

impl<'a> AuditEntry<'a> {
    /// An entry with only the action set; fill the rest with the builder methods.
    #[must_use]
    pub const fn new(action: AuditAction) -> Self {
        Self {
            actor_id: None,
            action,
            target: None,
            target_id: None,
            ip: None,
            metadata: None,
        }
    }

    /// Set the acting user.
    #[must_use]
    pub const fn actor(mut self, actor_id: &'a str) -> Self {
        self.actor_id = Some(actor_id);
        self
    }

    /// Set the target kind and id.
    #[must_use]
    pub const fn target(mut self, target: AuditTarget, target_id: &'a str) -> Self {
        self.target = Some(target);
        self.target_id = Some(target_id);
        self
    }

    /// Set the client address.
    #[must_use]
    pub const fn ip(mut self, ip: &'a str) -> Self {
        self.ip = Some(ip);
        self
    }

    /// Set the metadata object.
    #[must_use]
    pub fn metadata(mut self, metadata: Value) -> Self {
        self.metadata = Some(metadata);
        self
    }
}

/// `"unknown"` (the `ClientIp` fallback) and empty strings are not addresses: store `NULL`, as
/// TS does through `auditIpFrom` / `ip === "unknown" ? null : ip`.
fn stored_ip(ip: Option<&str>) -> Option<&str> {
    ip.filter(|ip| !ip.is_empty() && *ip != "unknown")
}

/// `options.x || null`: empty strings are stored as `NULL`.
fn non_empty(value: Option<&str>) -> Option<&str> {
    value.filter(|v| !v.is_empty())
}

/// Record an audit entry.
///
/// Runs on the pool, outside any caller transaction, so the entry exists even when the caller
/// later rolls back and an audit failure can never undo a committed mutation. A failure is
/// logged at `error` and swallowed: auditing must not fail the request it describes.
#[tracing::instrument(skip_all, fields(action = entry.action.as_str()))]
pub async fn record(db: &PgPool, entry: AuditEntry<'_>) {
    if let Err(err) = try_record(db, &entry).await {
        tracing::error!(error = %err, action = entry.action.as_str(), "audit entry could not be recorded");
    }
}

/// [`record`] without the error swallowing, for callers (and tests) that must know. Returns the
/// new row's id.
pub async fn try_record(db: &PgPool, entry: &AuditEntry<'_>) -> AppResult<String> {
    let id = new_cuid();
    let metadata = match &entry.metadata {
        None | Some(Value::Null) => Value::Object(serde_json::Map::new()),
        Some(value) => value.clone(),
    };
    sqlx::query!(
        r#"INSERT INTO audit_log (id, "actorId", action, "targetType", "targetId", ip, metadata, "createdAt")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)"#,
        id,
        non_empty(entry.actor_id),
        entry.action.as_str(),
        entry.target.map(AuditTarget::as_str),
        non_empty(entry.target_id),
        stored_ip(entry.ip),
        metadata,
        Utc::now().naive_utc(),
    )
    .execute(db)
    .await?;
    Ok(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_names_are_unique_and_dotted() {
        let mut seen = std::collections::HashSet::new();
        for action in AuditAction::ALL {
            let name = action.as_str();
            assert!(seen.insert(name), "duplicate {name}");
            assert!(name.contains('.'), "{name}");
            assert!(
                name.chars()
                    .all(|c| c.is_ascii_lowercase() || c == '.' || c == '_'),
                "{name}"
            );
        }
        assert_eq!(AuditAction::ALL.len(), 77);
    }

    #[test]
    fn unknown_and_empty_ips_are_not_stored() {
        assert_eq!(stored_ip(Some("unknown")), None);
        assert_eq!(stored_ip(Some("")), None);
        assert_eq!(stored_ip(None), None);
        assert_eq!(stored_ip(Some("10.0.0.7")), Some("10.0.0.7"));
    }
}
