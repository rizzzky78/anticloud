//! Pure folder-tree rules (pure parts of R3.2; port of `lib/folders.ts` helpers and the
//! path checks in `actions/folders.ts`).
//!
//! Files live at a virtual `folderPath`. A `folder` row on a path (or any ancestor) adds an
//! owner, dedication, isolation and shares that cascade over its whole subtree; paths with
//! no row anywhere in their chain stay an open namespace. This module holds the path
//! arithmetic and the decision fold over the folder rows of a chain; loading those rows is
//! the caller's job (W2-B). `rankOf` is [`Role::rank`].

use chrono::{DateTime, Utc};

use crate::access::resolve::max_level;
use crate::error::AppError;
use crate::model::Role;

/// The chain of a path: `/a/b/c` → `["/a", "/a/b", "/a/b/c"]`. Root has no ancestors.
#[must_use]
pub fn ancestor_paths(path: &str) -> Vec<String> {
    let mut running = String::with_capacity(path.len());
    path.split('/')
        .filter(|segment| !segment.is_empty())
        .map(|segment| {
            running.push('/');
            running.push_str(segment);
            running.clone()
        })
        .collect()
}

/// Last segment of a path, or `/` for root.
#[must_use]
pub fn folder_name(path: &str) -> &str {
    path.split('/')
        .rfind(|segment| !segment.is_empty())
        .unwrap_or("/")
}

/// Parent of a path (`/a/b` → `/a`, `/a` → `/`, root → `/`).
#[must_use]
pub fn parent_path(path: &str) -> String {
    let mut segments: Vec<&str> = path.split('/').filter(|segment| !segment.is_empty()).collect();
    segments.pop();
    format!("/{}", segments.join("/"))
}

/// Path of `name` inside `parent` (both already normalised).
#[must_use]
pub fn child_path(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{name}")
    } else {
        format!("{parent}/{name}")
    }
}

/// Whether `path` is `root` or lies below it: the `covers` predicate
/// (`path = root OR starts_with(path, root || '/')`) of the SQL gates.
#[must_use]
pub fn is_within(path: &str, root: &str) -> bool {
    path == root || path.strip_prefix(root).is_some_and(|rest| rest.starts_with('/'))
}

/// Check a folder move or rename from `from` to `to` (`relocate` in `actions/folders.ts`).
///
/// Returns `Ok(false)` when nothing moves (`to == from`) and `Ok(true)` when the subtree
/// must be relocated; moving a folder inside itself is a `BAD_REQUEST`.
pub fn needs_relocation(from: &str, to: &str) -> Result<bool, AppError> {
    if to == from {
        return Ok(false);
    }
    if to.strip_prefix(from).is_some_and(|rest| rest.starts_with('/')) {
        return Err(AppError::bad_request("A folder cannot be moved inside itself"));
    }
    Ok(true)
}

/// New location of `path` after its ancestor `from` moved to `to`, or `None` when `path`
/// is outside `from`.
///
/// TS quirk (bug, not ported): the TS `UPDATE` rebases with
/// `substr(path, from.length + 1)`, mixing JavaScript UTF-16 length with Postgres character
/// positions, which corrupts paths whose `from` contains astral characters (emoji). This
/// rebases on the exact prefix instead; the SQL in W3-B must use `char_length`.
#[must_use]
pub fn rebase_path(path: &str, from: &str, to: &str) -> Option<String> {
    if !is_within(path, from) {
        return None;
    }
    Some(format!("{to}{}", &path[from.len()..]))
}

/// One unexpired folder share (user or group) that applies to the caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FolderShare {
    /// Granted level.
    pub role: Role,
    /// Expiry, or `None` for a permanent share.
    pub expires_at: Option<DateTime<Utc>>,
}

/// What the caller is on one folder row of a chain, as loaded by the access layer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FolderFacts {
    /// The caller owns the folder.
    pub is_owner: bool,
    /// The folder isolates its subtree.
    pub isolated: bool,
    /// The caller is the dedicated user or a member of the dedicated group.
    pub is_dedicated: bool,
    /// Level granted to the dedicated user or group.
    pub dedicated_role: Role,
    /// Unexpired shares of this folder held by the caller directly or through a group.
    pub shares: Vec<FolderShare>,
}

/// Level a user holds on a path through folder ownership, dedication and shares
/// (`FolderGrant` in TS).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FolderGrant {
    /// Highest level granted through the chain.
    pub level: Option<Role>,
    /// Earliest expiry among the shares that apply (caps the permission cache TTL).
    pub earliest_expiry: Option<DateTime<Utc>>,
    /// At least one folder row exists along the path.
    pub governed: bool,
    /// An isolated folder along the path excludes this user: no access at all.
    pub blocked: bool,
}

impl FolderGrant {
    /// Whether the user may place files or create subfolders here (`canUpload`): open
    /// namespaces allow anyone, governed paths need EDITOR or above.
    #[must_use]
    pub fn can_upload(&self) -> bool {
        !self.governed || self.level.is_some_and(|level| level.at_least(Role::Editor))
    }
}

/// A folder-granted level never exceeds ADMIN.
const fn clamp_grant(role: Role) -> Role {
    match role {
        Role::Superadmin => Role::Admin,
        role => role,
    }
}

/// Fold the folder rows found on a path's chain into the caller's folder grant
/// (`folderGrantForPath` minus its query). `chain` holds the rows of
/// [`ancestor_paths`]`(path)` in any order; an empty slice is an ungoverned path.
#[must_use]
pub fn folder_grant(user_role: Role, chain: &[FolderFacts]) -> FolderGrant {
    let mut level = None;
    let mut earliest_expiry: Option<DateTime<Utc>> = None;
    let mut blocked = false;
    for folder in chain {
        if folder.is_owner {
            level = max_level(level, Some(Role::Admin));
        }
        if folder.is_dedicated {
            level = max_level(level, Some(clamp_grant(folder.dedicated_role)));
        }
        for share in &folder.shares {
            level = max_level(level, Some(clamp_grant(share.role)));
            if let Some(expiry) = share.expires_at {
                earliest_expiry = Some(earliest_expiry.map_or(expiry, |current| current.min(expiry)));
            }
        }
        if folder.isolated && !folder.is_owner && !folder.is_dedicated && folder.shares.is_empty() {
            blocked = true;
        }
    }
    if user_role == Role::Superadmin {
        blocked = false;
    }
    if blocked {
        return FolderGrant {
            level: None,
            earliest_expiry,
            governed: true,
            blocked,
        };
    }
    /* System guests stay read-only whatever the folder share says. */
    if user_role == Role::Guest && level.is_some_and(|l: Role| l.rank() > Role::Viewer.rank()) {
        level = Some(Role::Viewer);
    }
    FolderGrant {
        level,
        earliest_expiry,
        governed: !chain.is_empty(),
        blocked,
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;
    use crate::error::AppErrorCode;

    fn facts() -> FolderFacts {
        FolderFacts {
            is_owner: false,
            isolated: false,
            is_dedicated: false,
            dedicated_role: Role::Viewer,
            shares: Vec::new(),
        }
    }

    fn share(role: Role, expires_at: Option<DateTime<Utc>>) -> FolderShare {
        FolderShare { role, expires_at }
    }

    #[test]
    fn ancestors() {
        let cases: &[(&str, &[&str])] = &[
            ("/", &[]),
            ("", &[]),
            ("/a", &["/a"]),
            ("/a/b/c", &["/a", "/a/b", "/a/b/c"]),
            ("/a//b/", &["/a", "/a/b"]),
            ("/日本/📁", &["/日本", "/日本/📁"]),
        ];
        for (path, expected) in cases {
            assert_eq!(ancestor_paths(path), *expected, "{path:?}");
        }
        let deep = format!(
            "/{}",
            (0..32).map(|i| format!("d{i}")).collect::<Vec<_>>().join("/")
        );
        let out = ancestor_paths(&deep);
        assert_eq!(out.len(), 32);
        assert_eq!(out.last(), Some(&deep));
    }

    #[test]
    fn names_and_parents() {
        for (path, expected) in [
            ("/", "/"),
            ("", "/"),
            ("/a", "a"),
            ("/a/b/c", "c"),
            ("/a/b/", "b"),
            ("/Résumé files", "Résumé files"),
        ] {
            assert_eq!(folder_name(path), expected, "{path:?}");
        }
        for (path, expected) in [
            ("/", "/"),
            ("", "/"),
            ("/a", "/"),
            ("/a/b", "/a"),
            ("/a/b/c/", "/a/b"),
            ("//a//b", "/a"),
        ] {
            assert_eq!(parent_path(path), expected, "{path:?}");
        }
        assert_eq!(child_path("/", "a"), "/a");
        assert_eq!(child_path("/a", "b"), "/a/b");
    }

    #[test]
    fn containment_and_relocation() {
        assert!(is_within("/a", "/a"));
        assert!(is_within("/a/b", "/a"));
        assert!(!is_within("/ab", "/a"));
        assert!(!is_within("/a", "/a/b"));
        assert!(!needs_relocation("/a", "/a").unwrap());
        assert!(needs_relocation("/a", "/b/a").unwrap());
        assert!(needs_relocation("/a", "/ab").unwrap());
        let err = needs_relocation("/a", "/a/b").unwrap_err();
        assert_eq!(err.code(), AppErrorCode::BadRequest);
        assert_eq!(err.message(), "A folder cannot be moved inside itself");
        assert_eq!(rebase_path("/📁/x", "/📁", "/b").as_deref(), Some("/b/x"));
        assert_eq!(rebase_path("/📁", "/📁", "/b").as_deref(), Some("/b"));
        assert_eq!(rebase_path("/📁x", "/📁", "/b"), None);
    }

    #[test]
    fn ungoverned_path() {
        let grant = folder_grant(Role::Viewer, &[]);
        assert_eq!(
            grant,
            FolderGrant {
                level: None,
                earliest_expiry: None,
                governed: false,
                blocked: false
            }
        );
        assert!(grant.can_upload());
    }

    #[test]
    fn owner_of_a_parent_manages_descendants() {
        let grant = folder_grant(
            Role::Viewer,
            &[
                FolderFacts {
                    is_owner: true,
                    ..facts()
                },
                facts(),
            ],
        );
        assert_eq!(grant.level, Some(Role::Admin));
        assert!(grant.governed && !grant.blocked && grant.can_upload());
    }

    #[test]
    fn governed_without_a_grant_cannot_upload() {
        let grant = folder_grant(Role::Editor, &[facts()]);
        assert_eq!(grant.level, None);
        assert!(grant.governed && !grant.can_upload());
        let viewer = folder_grant(
            Role::Editor,
            &[FolderFacts {
                shares: vec![share(Role::Viewer, None)],
                ..facts()
            }],
        );
        assert!(!viewer.can_upload());
    }

    #[test]
    fn dedication_and_shares_take_the_highest_clamped_level() {
        let chain = [
            FolderFacts {
                is_dedicated: true,
                dedicated_role: Role::Superadmin,
                ..facts()
            },
            FolderFacts {
                shares: vec![share(Role::Editor, None)],
                ..facts()
            },
        ];
        assert_eq!(folder_grant(Role::Viewer, &chain).level, Some(Role::Admin));
        let dedicated = [FolderFacts {
            is_dedicated: true,
            dedicated_role: Role::Editor,
            ..facts()
        }];
        assert_eq!(folder_grant(Role::Viewer, &dedicated).level, Some(Role::Editor));
    }

    #[test]
    fn earliest_expiry_across_the_chain() {
        let early = Utc.with_ymd_and_hms(2026, 1, 1, 0, 0, 0).unwrap();
        let late = Utc.with_ymd_and_hms(2027, 1, 1, 0, 0, 0).unwrap();
        let chain = [
            FolderFacts {
                shares: vec![share(Role::Viewer, Some(late)), share(Role::Viewer, None)],
                ..facts()
            },
            FolderFacts {
                shares: vec![share(Role::Editor, Some(early))],
                ..facts()
            },
        ];
        let grant = folder_grant(Role::Viewer, &chain);
        assert_eq!(grant.earliest_expiry, Some(early));
        assert_eq!(grant.level, Some(Role::Editor));
    }

    #[test]
    fn isolation_blocks_non_members_only() {
        let isolated = FolderFacts {
            isolated: true,
            ..facts()
        };
        let blocked = folder_grant(
            Role::Admin,
            &[
                FolderFacts {
                    is_owner: true,
                    ..facts()
                },
                isolated.clone(),
            ],
        );
        assert_eq!(
            blocked,
            FolderGrant {
                level: None,
                earliest_expiry: None,
                governed: true,
                blocked: true
            }
        );
        assert!(!blocked.can_upload());

        assert!(!folder_grant(Role::Superadmin, std::slice::from_ref(&isolated)).blocked);
        let member = FolderFacts {
            is_dedicated: true,
            ..isolated.clone()
        };
        assert_eq!(folder_grant(Role::Viewer, &[member]).level, Some(Role::Viewer));
        let shared = FolderFacts {
            shares: vec![share(Role::Viewer, None)],
            ..isolated.clone()
        };
        assert!(!folder_grant(Role::Viewer, &[shared]).blocked);
        let owner = FolderFacts {
            is_owner: true,
            ..isolated
        };
        assert_eq!(folder_grant(Role::Viewer, &[owner]).level, Some(Role::Admin));
    }

    #[test]
    fn system_guest_stays_read_only() {
        let chain = [FolderFacts {
            is_owner: true,
            ..facts()
        }];
        assert_eq!(folder_grant(Role::Guest, &chain).level, Some(Role::Viewer));
        assert!(!folder_grant(Role::Guest, &chain).can_upload());
    }
}
