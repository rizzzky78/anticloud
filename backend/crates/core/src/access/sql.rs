//! SQL mirror of the resolver for lists, search and bulk jobs (R3.4; port of
//! `accessibleFilesSql` and `filterAccessibleFileIds` in `lib/permissions.ts`).
//!
//! [`push_accessible_files`] selects exactly the live files [`crate::access::resolve_access`]
//! (after the isolation gate) gives any level on. The two must never drift: the property
//! test below seeds a random mix of users, groups, folders, grants and files and compares
//! them for every caller, and it stays in the suite permanently. User ids are always bound,
//! never formatted into the SQL.

use std::collections::HashSet;

use sqlx::{PgPool, Postgres, QueryBuilder};

use crate::access::folders::{NOW_UTC, push_isolation_gate};
use crate::access::resolve::AccessUser;
use crate::error::AppResult;
use crate::model::Role;

/// Restrict a grant to the levels that manage a file.
const MANAGE_ROLES: &str = " IN ('ADMIN', 'SUPERADMIN')";

/// The folder path column of the `f` alias.
const PATH: &str = r#"f."folderPath""#;

/// Append the predicate (table alias `f`) selecting the live files `user` can read:
/// not soft-deleted, not expired, and resolvable to some level.
pub fn push_accessible_files(qb: &mut QueryBuilder<Postgres>, user: Option<AccessUser<'_>>) {
    qb.push(r#"f."deletedAt" IS NULL AND (f."expiresAt" IS NULL OR f."expiresAt" > "#)
        .push(NOW_UTC)
        .push(")");
    let Some(user) = user else {
        qb.push(r#" AND f.visibility = 'PUBLIC' AND f."isMentionRestricted" = false AND "#);
        push_isolation_gate(qb, None, PATH);
        return;
    };
    qb.push(" AND ");
    push_scope(qb, user, false);
}

/// Append the predicate (table alias `f`) selecting the files on which `user` holds manage
/// level (ADMIN), live or not: the caller decides about deleted and expired files.
pub fn push_managed_files(qb: &mut QueryBuilder<Postgres>, user: AccessUser<'_>) {
    push_scope(qb, user, true);
}

/// The files `user` resolves to any level on, or with `manage` to ADMIN.
fn push_scope(qb: &mut QueryBuilder<Postgres>, user: AccessUser<'_>, manage: bool) {
    if user.role == Role::Superadmin {
        qb.push("TRUE");
        return;
    }
    let id = || user.id.to_owned();
    let push_level = |qb: &mut QueryBuilder<Postgres>, role_column: &'static str| {
        if manage {
            qb.push(" AND ").push(role_column).push(MANAGE_ROLES);
        }
    };

    push_isolation_gate(qb, Some(user), PATH);
    qb.push(r#" AND (f."ownerId" = "#).push_bind(id());
    if user.role == Role::Admin {
        qb.push(r#" OR f."ownerId" IS NULL"#);
    }
    if manage && user.role == Role::Guest {
        /* No grant lifts a system guest above VIEWER. */
        qb.push(")");
        return;
    }
    qb.push(r#" OR EXISTS (SELECT 1 FROM file_permission fp WHERE fp."fileId" = f.id AND (fp."expiresAt" IS NULL OR fp."expiresAt" > "#)
        .push(NOW_UTC)
        .push(r#") AND fp."userId" = "#)
        .push_bind(id());
    push_level(qb, "fp.role");
    qb.push(r#") OR EXISTS (SELECT 1 FROM file_group_permission fgp JOIN group_member gm ON gm."groupId" = fgp."groupId" WHERE fgp."fileId" = f.id AND (fgp."expiresAt" IS NULL OR fgp."expiresAt" > "#)
        .push(NOW_UTC)
        .push(r#") AND gm."userId" = "#)
        .push_bind(id());
    push_level(qb, "fgp.role");
    qb.push(r#") OR EXISTS (SELECT 1 FROM folder fo WHERE (f."folderPath" = fo.path OR starts_with(f."folderPath", fo.path || '/')) AND (fo."ownerId" = "#)
        .push_bind(id());
    qb.push(r#" OR ((fo."dedicatedUserId" = "#).push_bind(id());
    qb.push(
        r#" OR fo."dedicatedGroupId" IN (SELECT gmd."groupId" FROM group_member gmd WHERE gmd."userId" = "#,
    )
    .push_bind(id());
    qb.push("))");
    push_level(qb, r#"fo."dedicatedRole""#);
    qb.push(r#") OR EXISTS (SELECT 1 FROM folder_permission fop WHERE fop."folderId" = fo.id AND (fop."expiresAt" IS NULL OR fop."expiresAt" > "#)
        .push(NOW_UTC)
        .push(r#") AND (fop."userId" = "#)
        .push_bind(id());
    qb.push(r#" OR fop."groupId" IN (SELECT gm2."groupId" FROM group_member gm2 WHERE gm2."userId" = "#)
        .push_bind(id());
    qb.push("))");
    push_level(qb, "fop.role");
    qb.push(")))");
    if manage && user.role != Role::Admin {
        qb.push(")");
        return;
    }
    qb.push(r#" OR (f.visibility = 'PUBLIC' AND (f."isMentionRestricted" = false OR EXISTS (SELECT 1 FROM file_mention fm WHERE fm."fileId" = f.id AND fm."mentionedUserId" = "#)
        .push_bind(id());
    qb.push("))))");
}

/// Of `file_ids`, the live ones `user` can read (`filterAccessibleFileIds`).
pub async fn filter_accessible(
    db: &PgPool,
    user: Option<AccessUser<'_>>,
    file_ids: &[String],
) -> AppResult<HashSet<String>> {
    if file_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let mut qb = QueryBuilder::new("SELECT f.id FROM file f WHERE f.id = ANY(");
    qb.push_bind(file_ids.to_vec()).push(") AND ");
    push_accessible_files(&mut qb, user);
    let ids: Vec<String> = qb.build_query_scalar().fetch_all(db).await?;
    Ok(ids.into_iter().collect())
}

/// Of `file_ids`, the ones `user` manages (ADMIN level).
pub async fn filter_managed(
    db: &PgPool,
    user: AccessUser<'_>,
    file_ids: &[String],
) -> AppResult<HashSet<String>> {
    let mut qb = QueryBuilder::new("SELECT f.id FROM file f WHERE f.id = ANY(");
    qb.push_bind(file_ids.to_vec()).push(") AND ");
    push_managed_files(&mut qb, user);
    let ids: Vec<String> = qb.build_query_scalar().fetch_all(db).await?;
    Ok(ids.into_iter().collect())
}

#[cfg(test)]
mod tests {
    use chrono::Duration;

    use super::*;
    use crate::access::cache::resolve_uncached;
    use crate::access::folders::now_utc;
    use crate::access::testing::Seed;
    use crate::model::{Timestamp, Visibility};

    /// splitmix64: a fixed-seed generator, so a failing mix reproduces.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let mut z = self.0;
            z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
            z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
            z ^ (z >> 31)
        }

        fn below(&mut self, n: usize) -> usize {
            usize::try_from(self.next() % n as u64).unwrap()
        }

        fn chance(&mut self, percent: u64) -> bool {
            self.next() % 100 < percent
        }

        fn pick<T: Copy>(&mut self, items: &[T]) -> T {
            items[self.below(items.len())]
        }
    }

    const ROLES: [Role; 5] = [
        Role::Superadmin,
        Role::Admin,
        Role::Editor,
        Role::Viewer,
        Role::Guest,
    ];

    /// No expiry, already expired, or expiring in the future.
    fn expiry(rng: &mut Rng, now: Timestamp) -> Option<Timestamp> {
        match rng.below(3) {
            0 => None,
            1 => Some(now - Duration::days(2)),
            _ => Some(now + Duration::days(2)),
        }
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn sql_mirror_matches_the_resolver(db: PgPool) {
        let mut rng = Rng(0x05EE_DA11_CE55);
        let seed = Seed::new(&db);
        let now = now_utc();

        let mut users = Vec::new();
        for role in [
            Role::Superadmin,
            Role::Admin,
            Role::Admin,
            Role::Editor,
            Role::Viewer,
            Role::Viewer,
            Role::Viewer,
            Role::Guest,
            Role::Guest,
        ] {
            users.push((seed.user(role).await, role));
        }
        let ids: Vec<&str> = users.iter().map(|(id, _)| id.as_str()).collect();

        let mut groups = Vec::new();
        for _ in 0..3 {
            let members: Vec<&str> = ids.iter().copied().filter(|_| rng.chance(40)).collect();
            groups.push(seed.group(&members).await);
        }

        for path in ["/a", "/a/b", "/a/b/c", "/d", "/d/e", "/f", "/f/g"] {
            let owner = rng.chance(70).then(|| rng.pick(&ids));
            let folder = seed.folder(path, owner, rng.chance(35)).await;
            match rng.below(3) {
                0 => {
                    seed.dedicate(&folder, rng.pick(&ids), false, rng.pick(&ROLES))
                        .await;
                }
                1 => {
                    seed.dedicate(&folder, &groups[rng.below(groups.len())], true, rng.pick(&ROLES))
                        .await;
                }
                _ => {}
            }
            let mut shared_users = HashSet::new();
            let mut shared_groups = HashSet::new();
            for _ in 0..rng.below(3) {
                if rng.chance(50) {
                    let user = rng.pick(&ids);
                    if shared_users.insert(user) {
                        seed.folder_share(&folder, user, false, rng.pick(&ROLES), expiry(&mut rng, now))
                            .await;
                    }
                } else {
                    let group = rng.below(groups.len());
                    if shared_groups.insert(group) {
                        seed.folder_share(
                            &folder,
                            &groups[group],
                            true,
                            rng.pick(&ROLES),
                            expiry(&mut rng, now),
                        )
                        .await;
                    }
                }
            }
        }

        let paths = ["/", "/a", "/a/b", "/a/b/c", "/a/bc", "/d", "/d/e", "/f/g", "/h"];
        let mut files = Vec::new();
        let mut live = HashSet::new();
        for _ in 0..150 {
            let owner = rng.chance(85).then(|| rng.pick(&ids));
            let visibility = if rng.chance(50) {
                Visibility::Public
            } else {
                Visibility::Private
            };
            let file = seed.file(owner, rng.pick(&paths), visibility).await;
            if rng.chance(30) {
                seed.exec(
                    r#"UPDATE file SET "isMentionRestricted" = true WHERE id = $1"#,
                    &file,
                )
                .await;
            }
            let mut alive = true;
            if rng.chance(10) {
                seed.exec(
                    r#"UPDATE file SET "deletedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
                    &file,
                )
                .await;
                alive = false;
            }
            match rng.below(10) {
                0 => {
                    seed.exec(
                        r#"UPDATE file SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 day' WHERE id = $1"#,
                        &file,
                    )
                    .await;
                    alive = false;
                }
                1 => {
                    seed.exec(
                        r#"UPDATE file SET "expiresAt" = (now() AT TIME ZONE 'UTC') + interval '1 day' WHERE id = $1"#,
                        &file,
                    )
                    .await;
                }
                _ => {}
            }
            let mut granted = HashSet::new();
            for _ in 0..rng.below(3) {
                let user = rng.pick(&ids);
                if granted.insert(user) {
                    seed.file_grant(&file, user, rng.pick(&ROLES), expiry(&mut rng, now))
                        .await;
                }
            }
            if rng.chance(30) {
                let group = &groups[rng.below(groups.len())];
                seed.group_file_grant(&file, group, rng.pick(&ROLES), expiry(&mut rng, now))
                    .await;
            }
            let mut mentioned = HashSet::new();
            for _ in 0..rng.below(3) {
                let user = rng.pick(&ids);
                if mentioned.insert(user) {
                    seed.mention(&file, user).await;
                }
            }
            if alive {
                live.insert(file.clone());
            }
            files.push(file);
        }

        let callers: Vec<Option<AccessUser<'_>>> = std::iter::once(None)
            .chain(
                users
                    .iter()
                    .map(|(id, role)| Some(AccessUser { id, role: *role })),
            )
            .collect();
        let mut checked = 0;
        for caller in callers {
            let via_sql = filter_accessible(&db, caller, &files).await.unwrap();
            let mut via_resolver = HashSet::new();
            for file in files.iter().filter(|file| live.contains(*file)) {
                if resolve_uncached(&db, caller, file, now)
                    .await
                    .unwrap()
                    .0
                    .is_some()
                {
                    via_resolver.insert(file.clone());
                }
            }
            assert_eq!(via_sql, via_resolver, "caller {caller:?}");
            checked += via_sql.len();

            let Some(caller) = caller else { continue };
            let managed = filter_managed(&db, caller, &files).await.unwrap();
            let mut manageable = HashSet::new();
            for file in &files {
                let (level, _) = resolve_uncached(&db, Some(caller), file, now).await.unwrap();
                if level.is_some_and(|level| level.at_least(Role::Admin)) {
                    manageable.insert(file.clone());
                }
            }
            assert_eq!(managed, manageable, "managed by {caller:?}");
        }
        assert!(checked > 0, "the seed must grant something");
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn empty_input_runs_no_query(db: PgPool) {
        db.close().await;
        assert!(filter_accessible(&db, None, &[]).await.unwrap().is_empty());
    }

    #[test]
    fn user_ids_are_bound_never_inlined() {
        let id = "u'; DROP TABLE file; --";
        for role in [Role::Admin, Role::Editor, Role::Viewer, Role::Guest] {
            let mut qb = QueryBuilder::<Postgres>::new("");
            push_accessible_files(&mut qb, Some(AccessUser { id, role }));
            let sql = qb.sql();
            let sql = sql.as_str();
            assert!(!sql.contains(id));
            for source in [
                "file_permission",
                "file_group_permission",
                "folder_permission",
                "file_mention",
                "folder iso",
            ] {
                assert!(sql.contains(source), "{source}");
            }
            assert_eq!(sql.contains(r#"f."ownerId" IS NULL"#), role == Role::Admin);
        }
        let mut qb = QueryBuilder::<Postgres>::new("");
        push_accessible_files(
            &mut qb,
            Some(AccessUser {
                id,
                role: Role::Superadmin,
            }),
        );
        assert!(!qb.sql().as_str().contains("$1"));
        let mut qb = QueryBuilder::<Postgres>::new("");
        push_accessible_files(&mut qb, None);
        assert!(
            qb.sql()
                .as_str()
                .contains("NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated")
        );
        assert!(!qb.sql().as_str().contains("$1"));
    }
}
