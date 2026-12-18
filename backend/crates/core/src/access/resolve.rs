//! Pure file access resolver (R3.1; port of `lib/permissions.ts#resolveAccess`).
//!
//! The single source of truth for file access rules: every read path (detail page,
//! download, list, search, bulk ZIP, share token) must agree with it, and the SQL mirror
//! (R3.4) is property-tested against it. Resolution order, identical to TS:
//!
//! 1. SUPERADMIN bypass.
//! 2. Owner → ADMIN.
//! 3. Unowned file + global ADMIN → ADMIN (orphan management).
//! 4. Highest explicit grant (direct, group, inherited folder). System GUESTs stay
//!    read-only and no grant confers SUPERADMIN.
//! 5. Mention-restriction gate (visibility-derived access only).
//! 6. PUBLIC visibility: global ADMIN → ADMIN (moderation), user → VIEWER, anonymous →
//!    GUEST.
//!
//! The higher of steps 4 and 6 wins. Folder isolation is applied by the caller before
//! this resolver (an isolated subtree yields no access at all for non-members), and the
//! file password is a separate content gate.

use crate::model::{Role, Visibility};

/// The higher of two optional levels (`maxLevel` / `higher` in TS).
#[must_use]
pub fn max_level(a: Option<Role>, b: Option<Role>) -> Option<Role> {
    match (a, b) {
        (Some(a), Some(b)) => Some(if a.rank() >= b.rank() { a } else { b }),
        (a, None) => a,
        (None, b) => b,
    }
}

/// The signed-in caller, as far as access is concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccessUser<'a> {
    /// User id.
    pub id: &'a str,
    /// System role.
    pub role: Role,
}

/// The file facts the resolver reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccessFile<'a> {
    /// Owner, or `None` for an orphaned file.
    pub owner_id: Option<&'a str>,
    /// Visibility.
    pub visibility: Visibility,
    /// Public access is limited to mentioned users (`isMentionRestricted`).
    pub mention_restricted: bool,
}

/// Unexpired explicit grants the caller holds on the file, one slot per source.
///
/// Each slot holds the highest grant of that source; the loader folds several group or
/// folder grants with [`max_level`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct GrantSet {
    /// `file_permission` for this user.
    pub direct: Option<Role>,
    /// Highest `file_group_permission` through a group the user belongs to.
    pub group: Option<Role>,
    /// Highest inherited folder level (`folder_grant`): ownership, dedication or share.
    pub folder: Option<Role>,
}

impl GrantSet {
    /// The highest grant across every source.
    #[must_use]
    pub fn highest(self) -> Option<Role> {
        max_level(max_level(self.direct, self.group), self.folder)
    }
}

/// Everything [`resolve_access`] needs for one (caller, file) pair.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccessContext<'a> {
    /// The caller, or `None` for anonymous.
    pub user: Option<AccessUser<'a>>,
    /// The file.
    pub file: AccessFile<'a>,
    /// Explicit grants; ignored for anonymous callers.
    pub grants: GrantSet,
    /// The caller is mentioned on the file (`file_mention`).
    pub mentioned: bool,
}

/// Resolve the caller's access level on a file, or `None` for no access.
#[must_use]
pub fn resolve_access(ctx: &AccessContext<'_>) -> Option<Role> {
    let AccessContext {
        user,
        file,
        grants,
        mentioned,
    } = *ctx;
    if let Some(user) = user {
        if user.role == Role::Superadmin {
            return Some(Role::Superadmin);
        }
        match file.owner_id {
            Some(owner) if owner == user.id => return Some(Role::Admin),
            None if user.role == Role::Admin => return Some(Role::Admin),
            _ => {}
        }
    }

    let grant_level = user.and_then(|user| {
        let level = match grants.highest()? {
            Role::Superadmin => Role::Admin,
            level => level,
        };
        Some(
            if user.role == Role::Guest && level.rank() > Role::Viewer.rank() {
                Role::Viewer
            } else {
                level
            },
        )
    });

    let passes_mention_gate = !file.mention_restricted || (user.is_some() && mentioned);
    let visibility_level =
        (file.visibility == Visibility::Public && passes_mention_gate).then(|| match user {
            Some(user) if user.role == Role::Admin => Role::Admin,
            Some(_) => Role::Viewer,
            None => Role::Guest,
        });

    max_level(grant_level, visibility_level)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Role::{Admin, Editor, Guest, Superadmin, Viewer};
    use crate::model::Visibility::{Private, Public};

    /// `(label, caller, file, grants, mentioned, expected)`.
    type Case = (
        &'static str,
        Option<AccessUser<'static>>,
        AccessFile<'static>,
        GrantSet,
        bool,
        Option<Role>,
    );

    const ROLES: [Role; 5] = [Superadmin, Admin, Editor, Viewer, Guest];

    fn user(role: Role) -> AccessUser<'static> {
        AccessUser { id: "me", role }
    }

    fn file(owner_id: Option<&'static str>, visibility: Visibility, restricted: bool) -> AccessFile<'static> {
        AccessFile {
            owner_id,
            visibility,
            mention_restricted: restricted,
        }
    }

    fn direct(role: Option<Role>) -> GrantSet {
        GrantSet {
            direct: role,
            ..GrantSet::default()
        }
    }

    fn resolve(
        user: Option<AccessUser<'static>>,
        file: AccessFile<'static>,
        grants: GrantSet,
        mentioned: bool,
    ) -> Option<Role> {
        resolve_access(&AccessContext {
            user,
            file,
            grants,
            mentioned,
        })
    }

    #[test]
    fn superadmin_always_resolves_to_superadmin() {
        for grant in ROLES.map(Some).into_iter().chain([None]) {
            let level = resolve(
                Some(user(Superadmin)),
                file(Some("other"), Private, true),
                direct(grant),
                false,
            );
            assert_eq!(level, Some(Superadmin), "grant {grant:?}");
        }
    }

    #[test]
    fn owner_gets_admin_whatever_the_system_role() {
        for role in [Admin, Editor, Viewer, Guest] {
            assert_eq!(
                resolve(
                    Some(user(role)),
                    file(Some("me"), Private, true),
                    GrantSet::default(),
                    false
                ),
                Some(Admin)
            );
        }
    }

    /// One row per branch of the resolution order, transcribed from
    /// `tests/unit/lib/permissions.test.ts` plus multi-source grant rows.
    #[test]
    #[expect(clippy::too_many_lines, reason = "one data row per resolution branch")]
    fn resolution_table() {
        let other = Some("other");
        let g = |direct, group, folder| GrantSet {
            direct,
            group,
            folder,
        };
        let none = GrantSet::default();
        let cases: &[Case] = &[
            (
                "global ADMIN manages an orphan private file",
                Some(user(Admin)),
                file(None, Private, false),
                none,
                false,
                Some(Admin),
            ),
            (
                "global ADMIN manages an orphan public file",
                Some(user(Admin)),
                file(None, Public, true),
                none,
                false,
                Some(Admin),
            ),
            (
                "global EDITOR cannot read an orphan private file",
                Some(user(Editor)),
                file(None, Private, false),
                none,
                false,
                None,
            ),
            (
                "VIEWER reads an orphan public file",
                Some(user(Viewer)),
                file(None, Public, false),
                none,
                false,
                Some(Viewer),
            ),
            (
                "stranger VIEWER has no access to a private file",
                Some(user(Viewer)),
                file(other, Private, false),
                none,
                false,
                None,
            ),
            (
                "global ADMIN cannot read another user's private file",
                Some(user(Admin)),
                file(other, Private, false),
                none,
                false,
                None,
            ),
            (
                "anonymous has no access to a private file",
                None,
                file(other, Private, false),
                none,
                false,
                None,
            ),
            (
                "anonymous has no access to an orphan private file",
                None,
                file(None, Private, false),
                none,
                false,
                None,
            ),
            (
                "anonymous reads a public file as GUEST",
                None,
                file(other, Public, false),
                none,
                false,
                Some(Guest),
            ),
            (
                "anonymous ignores grants",
                None,
                file(other, Private, false),
                direct(Some(Editor)),
                true,
                None,
            ),
            (
                "VIEWER on a public file",
                Some(user(Viewer)),
                file(other, Public, false),
                none,
                false,
                Some(Viewer),
            ),
            (
                "EDITOR role on a public file is only VIEWER",
                Some(user(Editor)),
                file(other, Public, false),
                none,
                false,
                Some(Viewer),
            ),
            (
                "GUEST role user on a public file",
                Some(user(Guest)),
                file(other, Public, false),
                none,
                false,
                Some(Viewer),
            ),
            (
                "global ADMIN moderates a public file",
                Some(user(Admin)),
                file(other, Public, false),
                none,
                false,
                Some(Admin),
            ),
            (
                "VIEWER grant on a private file",
                Some(user(Viewer)),
                file(other, Private, false),
                direct(Some(Viewer)),
                false,
                Some(Viewer),
            ),
            (
                "EDITOR grant lifts a VIEWER above their system role",
                Some(user(Viewer)),
                file(other, Private, false),
                direct(Some(Editor)),
                false,
                Some(Editor),
            ),
            (
                "ADMIN grant lifts a VIEWER to ADMIN",
                Some(user(Viewer)),
                file(other, Private, false),
                direct(Some(Admin)),
                false,
                Some(Admin),
            ),
            (
                "a SUPERADMIN grant is clamped to ADMIN",
                Some(user(Viewer)),
                file(other, Private, false),
                direct(Some(Superadmin)),
                false,
                Some(Admin),
            ),
            (
                "system GUEST with an EDITOR grant stays VIEWER",
                Some(user(Guest)),
                file(other, Private, false),
                direct(Some(Editor)),
                false,
                Some(Viewer),
            ),
            (
                "system GUEST with an ADMIN grant stays VIEWER",
                Some(user(Guest)),
                file(other, Private, false),
                direct(Some(Admin)),
                false,
                Some(Viewer),
            ),
            (
                "system GUEST with a SUPERADMIN grant stays VIEWER",
                Some(user(Guest)),
                file(other, Private, false),
                direct(Some(Superadmin)),
                false,
                Some(Viewer),
            ),
            (
                "system GUEST with a GUEST grant",
                Some(user(Guest)),
                file(other, Private, false),
                direct(Some(Guest)),
                false,
                Some(Guest),
            ),
            (
                "system GUEST with a folder ADMIN grant stays VIEWER",
                Some(user(Guest)),
                file(other, Private, false),
                g(None, None, Some(Admin)),
                false,
                Some(Viewer),
            ),
            (
                "the higher of grant and visibility wins (grant)",
                Some(user(Viewer)),
                file(other, Public, false),
                direct(Some(Editor)),
                false,
                Some(Editor),
            ),
            (
                "the higher of grant and visibility wins (visibility)",
                Some(user(Admin)),
                file(other, Public, false),
                direct(Some(Viewer)),
                false,
                Some(Admin),
            ),
            (
                "a GUEST grant on a public file still reads as VIEWER",
                Some(user(Viewer)),
                file(other, Public, false),
                direct(Some(Guest)),
                false,
                Some(Viewer),
            ),
            (
                "mention-restricted public file hides from non-mentioned VIEWER",
                Some(user(Viewer)),
                file(other, Public, true),
                none,
                false,
                None,
            ),
            (
                "mention-restricted public file hides from non-mentioned global ADMIN",
                Some(user(Admin)),
                file(other, Public, true),
                none,
                false,
                None,
            ),
            (
                "mention-restricted public file is readable when mentioned",
                Some(user(Viewer)),
                file(other, Public, true),
                none,
                true,
                Some(Viewer),
            ),
            (
                "mentioned global ADMIN moderates a restricted public file",
                Some(user(Admin)),
                file(other, Public, true),
                none,
                true,
                Some(Admin),
            ),
            (
                "anonymous is blocked by the mention gate",
                None,
                file(other, Public, true),
                none,
                true,
                None,
            ),
            (
                "explicit grants bypass the mention gate",
                Some(user(Viewer)),
                file(other, Public, true),
                direct(Some(Editor)),
                false,
                Some(Editor),
            ),
            (
                "mention on a private file grants nothing",
                Some(user(Viewer)),
                file(other, Private, true),
                none,
                true,
                None,
            ),
            (
                "a group grant alone",
                Some(user(Viewer)),
                file(other, Private, false),
                g(None, Some(Editor), None),
                false,
                Some(Editor),
            ),
            (
                "a folder grant alone",
                Some(user(Editor)),
                file(other, Private, false),
                g(None, None, Some(Viewer)),
                false,
                Some(Viewer),
            ),
            (
                "group beats direct and folder",
                Some(user(Viewer)),
                file(other, Private, false),
                g(Some(Viewer), Some(Admin), Some(Editor)),
                false,
                Some(Admin),
            ),
            (
                "folder beats direct and group",
                Some(user(Viewer)),
                file(other, Private, false),
                g(Some(Viewer), Some(Editor), Some(Admin)),
                false,
                Some(Admin),
            ),
            (
                "direct beats group and folder",
                Some(user(Viewer)),
                file(other, Private, false),
                g(Some(Editor), Some(Viewer), Some(Guest)),
                false,
                Some(Editor),
            ),
            (
                "a folder SUPERADMIN level is clamped to ADMIN",
                Some(user(Editor)),
                file(other, Private, false),
                g(None, None, Some(Superadmin)),
                false,
                Some(Admin),
            ),
        ];
        assert!(cases.len() >= 30);
        for (label, caller, f, grants, mentioned, expected) in cases {
            assert_eq!(resolve(*caller, *f, *grants, *mentioned), *expected, "{label}");
        }
    }

    #[test]
    fn max_level_prefers_the_higher_rank() {
        assert_eq!(max_level(None, None), None);
        assert_eq!(max_level(Some(Viewer), None), Some(Viewer));
        assert_eq!(max_level(None, Some(Guest)), Some(Guest));
        assert_eq!(max_level(Some(Viewer), Some(Admin)), Some(Admin));
        assert_eq!(max_level(Some(Editor), Some(Viewer)), Some(Editor));
        assert_eq!(GrantSet::default().highest(), None);
    }
}
