//! Folder access (R3.2; port of `lib/folders.ts` and the path checks in
//! `actions/folders.ts`).
//!
//! Files live at a virtual `folderPath`. A `folder` row on a path (or any ancestor) adds an
//! owner, dedication, isolation and shares that cascade over its whole subtree; paths with
//! no row anywhere in their chain stay an open namespace. The pure half is the path
//! arithmetic and [`folder_grant`], the decision fold over the folder rows of a chain; the
//! database half loads those rows ([`folder_grant_for_path`]), answers what a user may do
//! with a folder ([`folder_access`], [`assert_can_upload`]) and emits the isolation gate SQL
//! ([`push_isolation_gate`]). `rankOf` is [`Role::rank`].

use chrono::Utc;
use serde::Serialize;
use sqlx::{PgPool, Postgres, QueryBuilder};

use crate::access::resolve::{AccessUser, max_level};
use crate::error::{AppError, AppResult};
use crate::model::{Role, Timestamp};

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
    pub expires_at: Option<Timestamp>,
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
    pub earliest_expiry: Option<Timestamp>,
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
    let mut earliest_expiry: Option<Timestamp> = None;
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

/// SQL for "now" in the UTC wall-clock form every timestamp column holds.
pub(crate) const NOW_UTC: &str = "(now() AT TIME ZONE 'UTC')";

/// The current UTC wall-clock time, comparable with timestamp columns.
pub(crate) fn now_utc() -> Timestamp {
    Utc::now().naive_utc()
}

/// One joined row of [`load_chain`]: a folder and at most one of the caller's shares on it.
struct ChainRow {
    id: String,
    is_owner: bool,
    isolated: bool,
    is_dedicated: bool,
    dedicated_role: Role,
    share_role: Option<Role>,
    share_expires_at: Option<Timestamp>,
}

/// Load what `user_id` is on every folder row of `chain`, shares unexpired at `now`.
async fn load_chain(
    db: &PgPool,
    user_id: &str,
    chain: &[String],
    now: Timestamp,
) -> AppResult<Vec<FolderFacts>> {
    let rows = sqlx::query_as!(
        ChainRow,
        r#"SELECT fo.id, COALESCE(fo."ownerId" = $1, false) AS "is_owner!", fo.isolated,
            (COALESCE(fo."dedicatedUserId" = $1, false) OR EXISTS (
                SELECT 1 FROM group_member gm WHERE gm."groupId" = fo."dedicatedGroupId" AND gm."userId" = $1
            )) AS "is_dedicated!",
            fo."dedicatedRole" AS "dedicated_role: Role",
            fp.role AS "share_role?: Role", fp."expiresAt" AS "share_expires_at?"
        FROM folder fo
        LEFT JOIN folder_permission fp ON fp."folderId" = fo.id
            AND (fp."expiresAt" IS NULL OR fp."expiresAt" > $3)
            AND (fp."userId" = $1
                OR fp."groupId" IN (SELECT gm2."groupId" FROM group_member gm2 WHERE gm2."userId" = $1))
        WHERE fo.path = ANY($2)
        ORDER BY fo.id"#,
        user_id,
        chain,
        now
    )
    .fetch_all(db)
    .await?;

    let mut out: Vec<(String, FolderFacts)> = Vec::new();
    for row in rows {
        if out.last().is_none_or(|(id, _)| *id != row.id) {
            out.push((
                row.id.clone(),
                FolderFacts {
                    is_owner: row.is_owner,
                    isolated: row.isolated,
                    is_dedicated: row.is_dedicated,
                    dedicated_role: row.dedicated_role,
                    shares: Vec::new(),
                },
            ));
        }
        if let (Some(role), Some((_, facts))) = (row.share_role, out.last_mut()) {
            facts.shares.push(FolderShare {
                role,
                expires_at: row.share_expires_at,
            });
        }
    }
    Ok(out.into_iter().map(|(_, facts)| facts).collect())
}

/// Level `user` holds on `folder_path` through folder ownership, dedication and shares
/// (`folderGrantForPath`), with shares checked against `now`.
pub async fn folder_grant_for_path(
    db: &PgPool,
    user: AccessUser<'_>,
    folder_path: &str,
    now: Timestamp,
) -> AppResult<FolderGrant> {
    let chain = ancestor_paths(folder_path);
    if chain.is_empty() {
        return Ok(folder_grant(user.role, &[]));
    }
    let facts = load_chain(db, user.id, &chain, now).await?;
    Ok(folder_grant(user.role, &facts))
}

/// Whether an isolated folder along `folder_path` keeps any of `user_ids` out
/// ([`FolderGrant::blocked`] for several users at once). A file grant does not open such a folder.
pub async fn isolation_excludes_any(db: &PgPool, user_ids: &[String], folder_path: &str) -> AppResult<bool> {
    let chain = ancestor_paths(folder_path);
    if chain.is_empty() {
        return Ok(false);
    }
    Ok(sqlx::query_scalar!(
        r#"SELECT EXISTS (
            SELECT 1 FROM "user" u JOIN folder iso ON iso.isolated AND iso.path = ANY($2)
            WHERE u.id = ANY($1) AND u.role <> 'SUPERADMIN'
                AND iso."ownerId" IS DISTINCT FROM u.id AND iso."dedicatedUserId" IS DISTINCT FROM u.id
                AND NOT EXISTS (SELECT 1 FROM group_member gm
                    WHERE gm."groupId" = iso."dedicatedGroupId" AND gm."userId" = u.id)
                AND NOT EXISTS (SELECT 1 FROM folder_permission fp
                    WHERE fp."folderId" = iso.id
                        AND (fp."expiresAt" IS NULL OR fp."expiresAt" > (now() AT TIME ZONE 'UTC'))
                        AND (fp."userId" = u.id OR fp."groupId" IN (
                            SELECT gm2."groupId" FROM group_member gm2 WHERE gm2."userId" = u.id)))
        ) AS "excluded!""#,
        user_ids,
        &chain
    )
    .fetch_one(db)
    .await?)
}

/// Whether `folder_path` lies inside an isolated folder (the anonymous access gate,
/// `isIsolatedPath`).
pub async fn is_isolated_path(db: &PgPool, folder_path: &str) -> AppResult<bool> {
    let chain = ancestor_paths(folder_path);
    if chain.is_empty() {
        return Ok(false);
    }
    Ok(sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM folder WHERE path = ANY($1) AND isolated) AS "isolated!""#,
        &chain
    )
    .fetch_one(db)
    .await?)
}

/// Append the isolation gate (`isolationGateSql`): `path_expr` (a column such as
/// `f."folderPath"`, never user input) is not inside an isolated folder the caller is not a
/// member of. Mirrors [`FolderGrant::blocked`]: anonymous callers are excluded from every
/// isolated subtree, superadmins never are.
pub fn push_isolation_gate(
    qb: &mut QueryBuilder<Postgres>,
    user: Option<AccessUser<'_>>,
    path_expr: &'static str,
) {
    // Every fragment is a `&'static str` (`path_expr` is a column, never user input): SQL is
    // never built with `format!` (RUST_MIGRATION.md §12.2).
    let push_covers = |qb: &mut QueryBuilder<Postgres>| {
        qb.push("NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND (")
            .push(path_expr)
            .push(" = iso.path OR starts_with(")
            .push(path_expr)
            .push(", iso.path || '/'))");
    };
    let Some(user) = user else {
        push_covers(qb);
        qb.push(")");
        return;
    };
    if user.role == Role::Superadmin {
        qb.push("TRUE");
        return;
    }
    push_covers(qb);
    qb.push(r#" AND iso."ownerId" IS DISTINCT FROM "#)
        .push_bind(user.id.to_owned());
    qb.push(r#" AND iso."dedicatedUserId" IS DISTINCT FROM "#)
        .push_bind(user.id.to_owned());
    qb.push(r#" AND NOT EXISTS (SELECT 1 FROM group_member igm WHERE igm."groupId" = iso."dedicatedGroupId" AND igm."userId" = "#)
        .push_bind(user.id.to_owned());
    qb.push(r#") AND NOT EXISTS (SELECT 1 FROM folder_permission ifp WHERE ifp."folderId" = iso.id AND (ifp."expiresAt" IS NULL OR ifp."expiresAt" > "#)
        .push(NOW_UTC)
        .push(r#") AND (ifp."userId" = "#)
        .push_bind(user.id.to_owned());
    qb.push(r#" OR ifp."groupId" IN (SELECT igm2."groupId" FROM group_member igm2 WHERE igm2."userId" = "#)
        .push_bind(user.id.to_owned());
    qb.push("))))");
}

/// Whether the dedication targets one user or a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum DedicationKind {
    /// A single user.
    User,
    /// Every member of a group.
    Group,
}

/// Dedicated user or group of exactly one folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FolderDedication {
    /// User or group.
    pub kind: DedicationKind,
    /// User or group id.
    pub id: String,
    /// User or group name.
    pub name: String,
    /// Level granted inside.
    pub role: Role,
}

/// What a user may do with a folder path (`FolderAccess` in TS, same JSON shape).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[allow(
    clippy::struct_excessive_bools,
    reason = "mirrors the TS `FolderAccess` JSON shape the client reads"
)]
pub struct FolderAccess {
    /// The path asked about.
    pub path: String,
    /// A folder row exists for exactly this path.
    pub exists: bool,
    /// Owner of the folder row.
    pub owner_id: Option<String>,
    /// Owner's display name.
    pub owner_name: Option<String>,
    /// Level held on the path.
    pub level: Option<Role>,
    /// May upload files and create subfolders here.
    pub can_upload: bool,
    /// May rename, move, delete and share this folder.
    pub can_manage: bool,
    /// May change dedication and isolation: the folder owner or a superadmin.
    pub can_configure: bool,
    /// Dedicated user or group of exactly this folder.
    pub dedication: Option<FolderDedication>,
    /// This folder (exactly) is isolated.
    pub isolated: bool,
    /// Some ancestor (or this folder) is isolated.
    pub inside_isolated: bool,
}

/// The folder row of one path with the names `getFolderAccess` shows.
struct FolderRow {
    owner_id: Option<String>,
    owner_name: Option<String>,
    isolated: bool,
    dedicated_role: Role,
    dedicated_user_id: Option<String>,
    dedicated_user_name: Option<String>,
    dedicated_group_id: Option<String>,
    dedicated_group_name: Option<String>,
}

/// Resolve what `user` may do with the folder at `path` (`getFolderAccess`). Non-members of
/// an isolated subtree learn nothing about it.
pub async fn folder_access(db: &PgPool, user: AccessUser<'_>, path: &str) -> AppResult<FolderAccess> {
    let folder = if path == "/" {
        None
    } else {
        sqlx::query_as!(
            FolderRow,
            r#"SELECT fo."ownerId" AS owner_id, o.name AS "owner_name?", fo.isolated,
                fo."dedicatedRole" AS "dedicated_role: Role",
                du.id AS "dedicated_user_id?", du.name AS "dedicated_user_name?",
                g.id AS "dedicated_group_id?", g.name AS "dedicated_group_name?"
            FROM folder fo
            LEFT JOIN "user" o ON o.id = fo."ownerId"
            LEFT JOIN "user" du ON du.id = fo."dedicatedUserId"
            LEFT JOIN "group" g ON g.id = fo."dedicatedGroupId"
            WHERE fo.path = $1"#,
            path
        )
        .fetch_optional(db)
        .await?
    };

    let dedication = folder.as_ref().and_then(|f| {
        let role = f.dedicated_role;
        match (
            &f.dedicated_user_id,
            &f.dedicated_user_name,
            &f.dedicated_group_id,
            &f.dedicated_group_name,
        ) {
            (Some(id), Some(name), _, _) => Some(FolderDedication {
                kind: DedicationKind::User,
                id: id.clone(),
                name: name.clone(),
                role,
            }),
            (_, _, Some(id), Some(name)) => Some(FolderDedication {
                kind: DedicationKind::Group,
                id: id.clone(),
                name: name.clone(),
                role,
            }),
            _ => None,
        }
    });
    let not_root = path != "/";
    let inside_isolated = not_root && is_isolated_path(db, path).await?;

    if user.role == Role::Superadmin {
        return Ok(FolderAccess {
            path: path.to_owned(),
            exists: folder.is_some(),
            owner_id: folder.as_ref().and_then(|f| f.owner_id.clone()),
            owner_name: folder.as_ref().and_then(|f| f.owner_name.clone()),
            level: Some(Role::Superadmin),
            can_upload: true,
            can_manage: not_root,
            can_configure: not_root,
            dedication,
            isolated: folder.as_ref().is_some_and(|f| f.isolated),
            inside_isolated,
        });
    }

    let grant = folder_grant_for_path(db, user, path, now_utc()).await?;
    if grant.blocked {
        return Ok(FolderAccess {
            path: path.to_owned(),
            exists: false,
            owner_id: None,
            owner_name: None,
            level: None,
            can_upload: false,
            can_manage: false,
            can_configure: false,
            dedication: None,
            isolated: false,
            inside_isolated: false,
        });
    }

    /* A legacy folder (no rows) is manageable only by someone owning everything inside. */
    let can_manage = not_root
        && (grant.level.is_some_and(|level| level.at_least(Role::Admin))
            || (!grant.governed && owns_whole_subtree(db, user.id, path).await?));
    /* The owner of a legacy folder (no row yet) may configure it once it gets a row. */
    let can_configure = not_root
        && match &folder {
            Some(f) => f.owner_id.as_deref() == Some(user.id),
            None => can_manage,
        };

    Ok(FolderAccess {
        path: path.to_owned(),
        exists: folder.is_some(),
        owner_id: folder.as_ref().and_then(|f| f.owner_id.clone()),
        owner_name: folder.as_ref().and_then(|f| f.owner_name.clone()),
        level: grant.level,
        can_upload: grant.can_upload(),
        can_manage,
        can_configure,
        dedication,
        isolated: folder.as_ref().is_some_and(|f| f.isolated),
        inside_isolated,
    })
}

/// True when the subtree has files and every one, trashed ones included, is owned by `user_id`,
/// with no folder of someone else below: managing it reaches all of them.
async fn owns_whole_subtree(db: &PgPool, user_id: &str, path: &str) -> AppResult<bool> {
    let row = sqlx::query!(
        r#"SELECT COUNT(*) AS "total!", COUNT(*) FILTER (WHERE f."ownerId" = $1) AS "mine!",
            EXISTS (SELECT 1 FROM folder WHERE starts_with(path, $3) AND "ownerId" IS DISTINCT FROM $1)
                AS "foreign_folder!"
        FROM file f
        WHERE f."folderPath" = $2 OR starts_with(f."folderPath", $3)"#,
        user_id,
        path,
        format!("{path}/")
    )
    .fetch_one(db)
    .await?;
    Ok(row.total > 0 && row.total == row.mine && !row.foreign_folder)
}

/// Fail with `403` unless `user` may place files into `path` (`assertCanUpload`).
pub async fn assert_can_upload(db: &PgPool, user: AccessUser<'_>, path: &str) -> AppResult<FolderAccess> {
    let access = folder_access(db, user, path).await?;
    if !access.can_upload {
        return Err(AppError::forbidden(
            "You do not have permission to add files to this folder",
        ));
    }
    Ok(access)
}

#[cfg(test)]
mod tests {
    use chrono::NaiveDate;

    use super::*;
    use crate::access::cache::resolve_uncached;
    use crate::access::testing::Seed;
    use crate::error::AppErrorCode;
    use crate::model::Visibility;

    fn facts() -> FolderFacts {
        FolderFacts {
            is_owner: false,
            isolated: false,
            is_dedicated: false,
            dedicated_role: Role::Viewer,
            shares: Vec::new(),
        }
    }

    fn share(role: Role, expires_at: Option<Timestamp>) -> FolderShare {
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
        let early = NaiveDate::from_ymd_opt(2026, 1, 1)
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap();
        let late = NaiveDate::from_ymd_opt(2027, 1, 1)
            .unwrap()
            .and_hms_opt(0, 0, 0)
            .unwrap();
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

    /// Dedicated and isolated workspace: `/team` owned by `owner`, dedicated to `group` as
    /// EDITOR and isolated; `/team/sub` holds a file owned by `author`.
    struct Workspace {
        owner: String,
        member: String,
        outsider: String,
        admin: String,
        author: String,
        file: String,
    }

    async fn workspace(db: &PgPool) -> Workspace {
        let seed = Seed::new(db);
        let owner = seed.user(Role::Viewer).await;
        let member = seed.user(Role::Viewer).await;
        let outsider = seed.user(Role::Editor).await;
        let admin = seed.user(Role::Admin).await;
        let author = seed.user(Role::Viewer).await;
        let group = seed.group(&[&member, &author]).await;
        let team = seed.folder("/team", Some(&owner), true).await;
        seed.dedicate(&team, &group, true, Role::Editor).await;
        let file = seed.file(Some(&author), "/team/sub", Visibility::Public).await;
        Workspace {
            owner,
            member,
            outsider,
            admin,
            author,
            file,
        }
    }

    fn as_user(id: &str, role: Role) -> AccessUser<'_> {
        AccessUser { id, role }
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn member_sees_the_dedicated_subtree(db: PgPool) {
        let w = workspace(&db).await;
        let grant = folder_grant_for_path(&db, as_user(&w.member, Role::Viewer), "/team/sub", now_utc())
            .await
            .unwrap();
        assert_eq!(
            grant,
            FolderGrant {
                level: Some(Role::Editor),
                earliest_expiry: None,
                governed: true,
                blocked: false
            }
        );
        let (level, _) = resolve_uncached(&db, Some(as_user(&w.member, Role::Viewer)), &w.file, now_utc())
            .await
            .unwrap();
        assert_eq!(level, Some(Role::Editor));
        let access = folder_access(&db, as_user(&w.member, Role::Viewer), "/team")
            .await
            .unwrap();
        assert!(access.exists && access.can_upload && !access.can_manage && !access.can_configure);
        assert!(access.isolated && access.inside_isolated);
        let dedication = access.dedication.unwrap();
        assert_eq!(
            (dedication.kind, dedication.role),
            (DedicationKind::Group, Role::Editor)
        );
        assert!(
            assert_can_upload(&db, as_user(&w.member, Role::Viewer), "/team/sub")
                .await
                .is_ok()
        );
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn non_members_see_nothing(db: PgPool) {
        let w = workspace(&db).await;
        for (id, role) in [(&w.outsider, Role::Editor), (&w.admin, Role::Admin)] {
            let user = as_user(id, role);
            assert!(
                folder_grant_for_path(&db, user, "/team/sub", now_utc())
                    .await
                    .unwrap()
                    .blocked
            );
            /* The file is PUBLIC, yet isolation hides it. */
            assert_eq!(
                resolve_uncached(&db, Some(user), &w.file, now_utc())
                    .await
                    .unwrap()
                    .0,
                None
            );
            let access = folder_access(&db, user, "/team").await.unwrap();
            assert!(!access.exists && access.dedication.is_none() && !access.inside_isolated);
            let err = assert_can_upload(&db, user, "/team").await.unwrap_err();
            assert_eq!(
                err.message(),
                "You do not have permission to add files to this folder"
            );
        }
        assert_eq!(
            resolve_uncached(&db, None, &w.file, now_utc()).await.unwrap().0,
            None
        );
        assert!(is_isolated_path(&db, "/team/sub").await.unwrap());
        assert!(!is_isolated_path(&db, "/teamwork").await.unwrap());
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn parent_owner_manages_descendants(db: PgPool) {
        let w = workspace(&db).await;
        let owner = as_user(&w.owner, Role::Viewer);
        let (level, _) = resolve_uncached(&db, Some(owner), &w.file, now_utc())
            .await
            .unwrap();
        assert_eq!(level, Some(Role::Admin));
        let access = folder_access(&db, owner, "/team").await.unwrap();
        assert!(access.can_manage && access.can_configure && access.can_upload);
        assert_eq!(access.owner_id.as_deref(), Some(w.owner.as_str()));

        let author = as_user(&w.author, Role::Viewer);
        assert_eq!(
            resolve_uncached(&db, Some(author), &w.file, now_utc())
                .await
                .unwrap()
                .0,
            Some(Role::Admin)
        );
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn folder_shares_cascade_and_expire(db: PgPool) {
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let viewer = seed.user(Role::Viewer).await;
        let lapsed = seed.user(Role::Viewer).await;
        let finance = seed.folder("/Finance", Some(&owner), false).await;
        let now = now_utc();
        seed.folder_share(
            &finance,
            &viewer,
            false,
            Role::Viewer,
            Some(now + chrono::Duration::seconds(90)),
        )
        .await;
        seed.folder_share(
            &finance,
            &lapsed,
            false,
            Role::Editor,
            Some(now - chrono::Duration::hours(1)),
        )
        .await;
        let file = seed
            .file(Some(&owner), "/Finance/2026/q1", Visibility::Private)
            .await;

        let (level, ttl) = resolve_uncached(&db, Some(as_user(&viewer, Role::Viewer)), &file, now)
            .await
            .unwrap();
        assert_eq!(level, Some(Role::Viewer));
        assert_eq!(ttl, 90, "capped by the share expiry");
        assert_eq!(
            resolve_uncached(&db, Some(as_user(&lapsed, Role::Viewer)), &file, now)
                .await
                .unwrap()
                .0,
            None
        );
        let access = folder_access(&db, as_user(&viewer, Role::Viewer), "/Finance")
            .await
            .unwrap();
        assert!(!access.can_upload && !access.can_manage);
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn legacy_folders_follow_file_ownership(db: PgPool) {
        let seed = Seed::new(&db);
        let me = seed.user(Role::Viewer).await;
        let other = seed.user(Role::Viewer).await;
        seed.file(Some(&me), "/mine/a", Visibility::Private).await;
        seed.file(Some(&me), "/mixed", Visibility::Private).await;
        seed.file(Some(&other), "/mixed/b", Visibility::Private).await;
        let user = as_user(&me, Role::Viewer);

        let mine = folder_access(&db, user, "/mine").await.unwrap();
        assert!(!mine.exists && mine.can_upload && mine.can_manage && mine.can_configure);
        let mixed = folder_access(&db, user, "/mixed").await.unwrap();
        assert!(mixed.can_upload && !mixed.can_manage && !mixed.can_configure);
        let root = folder_access(&db, user, "/").await.unwrap();
        assert!(root.can_upload && !root.can_manage);
        let superadmin = folder_access(&db, as_user(&other, Role::Superadmin), "/mixed")
            .await
            .unwrap();
        assert_eq!(superadmin.level, Some(Role::Superadmin));
        assert!(superadmin.can_manage && superadmin.can_configure);
    }
}
