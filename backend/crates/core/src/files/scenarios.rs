//! R5 acceptance scenarios on a fresh `#[sqlx::test]` database, the dev Redis and MinIO.

use ::redis::AsyncCommands;
use sqlx::PgPool;

use crate::access::testing::{Seed, ctx};
use crate::access::{AccessUser, folder_access};
use crate::content::{ContentSwap, replace_file_content};
use crate::files::lifecycle::{self, FileFlag};
use crate::files::list::{self, ListOptions};
use crate::files::{Actor, FileSort, SortDir, mutate};
use crate::folders;
use crate::model::{Role, Visibility};
use crate::scan::ScanPolicy;
use crate::versions;

const POLICY: ScanPolicy = ScanPolicy {
    enabled: false,
    strict: false,
};

fn actor(id: &str, role: Role) -> Actor<'_> {
    Actor {
        id,
        role,
        name: "Tester",
        ip: "127.0.0.1",
    }
}

fn ids(page: &crate::files::FilePage) -> Vec<String> {
    page.buckets
        .iter()
        .flat_map(|b| b.files.iter().map(|f| f.id.clone()))
        .collect()
}

/// Twelve files in `/docs`, one minute apart, named `f00`..`f11` with growing sizes.
async fn twelve_files(seed: &Seed<'_>, owner: &str) -> Vec<String> {
    let mut out = Vec::new();
    for i in 0..12 {
        let id = seed.file(Some(owner), "/docs", Visibility::Private).await;
        sqlx::query(
            r#"UPDATE file SET "displayName" = $2, size = $3,
                "createdAt" = (now() AT TIME ZONE 'UTC') - make_interval(secs => $4) WHERE id = $1"#,
        )
        .bind(&id)
        .bind(format!("f{i:02}.txt"))
        .bind(i64::from(i) * 10)
        .bind(f64::from(12 - i))
        .execute(seed.db())
        .await
        .unwrap();
        out.push(id);
    }
    out
}

#[sqlx::test(migrations = "../../migrations")]
async fn listing_pages_walk_forward_and_back(db: PgPool) {
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let files = twelve_files(&seed, &owner).await;
    let user = Some(AccessUser {
        id: &owner,
        role: Role::Viewer,
    });

    let mut options = ListOptions {
        folder_path: Some("/docs".into()),
        page_size: Some(5),
        ..ListOptions::default()
    };
    let first = list::list_files_page(&db, POLICY, user, &options).await.unwrap();
    assert_eq!(first.prev_cursor, None);
    options.cursor.clone_from(&first.next_cursor);
    let second = list::list_files_page(&db, POLICY, user, &options).await.unwrap();
    options.cursor.clone_from(&second.next_cursor);
    let third = list::list_files_page(&db, POLICY, user, &options).await.unwrap();
    assert_eq!(third.next_cursor, None);

    let walked: Vec<String> = [&first, &second, &third].into_iter().flat_map(ids).collect();
    let newest_first: Vec<String> = files.iter().rev().cloned().collect();
    assert_eq!(walked, newest_first);
    assert!(
        first
            .buckets
            .iter()
            .all(|b| b.key == "today" && b.label == "Today")
    );

    let skipped = ListOptions {
        cursor: None,
        offset: Some(5),
        ..options.clone()
    };
    assert_eq!(
        ids(&list::list_files_page(&db, POLICY, user, &skipped).await.unwrap()),
        ids(&second),
        "offset paging matches the keyset walk"
    );

    let back = ListOptions {
        cursor: None,
        before: second.prev_cursor.clone(),
        ..options.clone()
    };
    assert_eq!(
        ids(&list::list_files_page(&db, POLICY, user, &back).await.unwrap()),
        ids(&first)
    );

    let by_name = ListOptions {
        sort: FileSort::Name,
        page_size: Some(20),
        ..ListOptions::default()
    };
    let page = list::list_files_page(&db, POLICY, user, &by_name).await.unwrap();
    assert_eq!(page.buckets[0].key, "all");
    assert_eq!(ids(&page), files);
    let by_size = ListOptions {
        sort: FileSort::Size,
        dir: Some(SortDir::Asc),
        page_size: Some(4),
        ..by_name
    };
    let page = list::list_files_page(&db, POLICY, user, &by_size).await.unwrap();
    assert_eq!(ids(&page), files[..4]);

    let guest = list::list_files_page(&db, POLICY, None, &ListOptions::default())
        .await
        .unwrap();
    assert!(guest.buckets.is_empty(), "private files never reach guests");
}

#[sqlx::test(migrations = "../../migrations")]
async fn trash_starred_and_recent_views(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let files = twelve_files(&seed, &owner).await;
    let me = actor(&owner, Role::Viewer);

    lifecycle::soft_delete(&ctx, &me, &files[0]).await.unwrap();
    lifecycle::soft_delete(&ctx, &me, &files[1]).await.unwrap();
    let trash = list::list_deleted_page(&db, me.access(), None, Some(1))
        .await
        .unwrap();
    assert_eq!(trash.files.len(), 1);
    let rest = list::list_deleted_page(&db, me.access(), trash.next_cursor.as_deref(), Some(1))
        .await
        .unwrap();
    assert_eq!(rest.next_cursor, None);

    crate::stars::set_starred(&db, &ctx.redis, me.access(), &files[5], true)
        .await
        .unwrap();
    let starred = list::list_starred_page(&db, POLICY, me.access(), None, None)
        .await
        .unwrap();
    assert_eq!(ids(&starred), [files[5].clone()]);
    assert!(starred.buckets[0].files[0].starred);

    mutate::rename(&ctx, &me, &files[7], "renamed.txt").await.unwrap();
    let recent = list::list_recent_page(&db, POLICY, me.access(), None, None)
        .await
        .unwrap();
    assert_eq!(ids(&recent), [files[7].clone()]);

    let restored = lifecycle::restore(&ctx, &me, &files[0]).await.unwrap();
    assert_eq!(restored.file_id, files[0]);
}

#[sqlx::test(migrations = "../../migrations")]
async fn visibility_bumps_the_perm_and_search_epochs(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let file = seed.file(Some(&owner), "/", Visibility::Private).await;
    let epoch_key = format!("perm:epoch:f:{file}");
    let search_before = crate::files::index::current_search_epoch(&ctx.redis)
        .await
        .unwrap();

    mutate::set_visibility(&ctx, &actor(&owner, Role::Viewer), &file, Visibility::Public)
        .await
        .unwrap();
    let file_epoch: Option<String> = ctx.redis.conn().get(&epoch_key).await.unwrap();
    assert!(file_epoch.is_some(), "the file's perm epoch was bumped");
    let search_after = crate::files::index::current_search_epoch(&ctx.redis)
        .await
        .unwrap();
    assert_ne!(search_before, search_after);
    let reader = seed.user(Role::Viewer).await;
    let level = crate::access::access_for(
        &db,
        &ctx.redis,
        Some(AccessUser {
            id: &reader,
            role: Role::Viewer,
        }),
        &file,
    )
    .await
    .unwrap();
    assert_eq!(level, Some(Role::Viewer));
}

#[sqlx::test(migrations = "../../migrations")]
async fn rename_rules_and_moves_into_isolated_folders(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let other = seed.user(Role::Viewer).await;
    let file = seed.file(Some(&owner), "/", Visibility::Private).await;
    seed.folder("/secret", Some(&other), true).await;
    let me = actor(&owner, Role::Viewer);

    let err = mutate::move_file(&ctx, &me, &file, "/secret").await.unwrap_err();
    assert_eq!(err.status(), 403);
    assert_eq!(
        err.message(),
        "You do not have permission to add files to this folder"
    );

    mutate::rename(&ctx, &me, &file, "  a/b.txt ").await.unwrap();
    let name: String = sqlx::query_scalar(r#"SELECT "displayName" FROM file WHERE id = $1"#)
        .bind(&file)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(name, "a_b.txt");
    assert_eq!(
        mutate::rename(&ctx, &me, &file, " \t")
            .await
            .unwrap_err()
            .message(),
        "Name is required"
    );

    lifecycle::set_flag(&ctx, &me, &file, FileFlag::ReadOnly, true)
        .await
        .unwrap();
    assert_eq!(
        mutate::rename(&ctx, &me, &file, "x").await.unwrap_err().status(),
        423
    );
    let stranger = actor(&other, Role::Viewer);
    assert_eq!(
        mutate::rename(&ctx, &stranger, &file, "x")
            .await
            .unwrap_err()
            .status(),
        403
    );
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_rename_rewrites_a_large_subtree_in_one_transaction(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    seed.folder("/📁big", Some(&owner), false).await;
    seed.folder("/📁big/sub", Some(&owner), false).await;
    sqlx::query(
        r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size)
        SELECT 'f' || g, $1, 'n.txt', '/📁big/d' || (g % 100), 'k' || g, 'text/plain', 1
        FROM generate_series(1, 10000) g"#,
    )
    .bind(&owner)
    .execute(&db)
    .await
    .unwrap();
    let me = actor(&owner, Role::Viewer);

    // One statement for all 10,000 rows is what keeps a rename fast (R5.3 allows 2 s). Counting
    // statements proves it on any machine; a stopwatch only measured how busy the host was.
    for sql in [
        "CREATE TABLE statements (at timestamptz DEFAULT now())",
        "CREATE FUNCTION count_statement() RETURNS trigger LANGUAGE plpgsql
            AS $$ BEGIN INSERT INTO statements DEFAULT VALUES; RETURN NULL; END $$",
        "CREATE TRIGGER count_statement AFTER UPDATE ON file
            FOR EACH STATEMENT EXECUTE FUNCTION count_statement()",
    ] {
        sqlx::query(sql).execute(&db).await.unwrap();
    }
    let result = folders::rename_folder(&ctx, &me, "/📁big", "b").await.unwrap();
    let statements: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM statements")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(statements, 1);
    assert_eq!(result.path, "/b");
    let moved: i64 =
        sqlx::query_scalar(r#"SELECT COUNT(*) FROM file WHERE starts_with("folderPath", '/b/d')"#)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(moved, 10_000);
    let folders: Vec<String> = sqlx::query_scalar("SELECT path FROM folder ORDER BY path")
        .fetch_all(&db)
        .await
        .unwrap();
    assert_eq!(folders, ["/b", "/b/sub"]);

    let err = folders::move_folder(&ctx, &me, "/b", "/b/sub").await.unwrap_err();
    assert_eq!(err.message(), "A folder cannot be moved inside itself");
    let deleted = folders::delete_folder(&ctx, &me, "/b").await.unwrap();
    assert_eq!(deleted.files_trashed, 10_000);
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_create_configure_and_upload_checks(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let member = seed.user(Role::Viewer).await;
    let group = seed.group(&[&member]).await;
    let me = actor(&owner, Role::Viewer);

    folders::create_folder(&ctx, &me, "/", "Team", None)
        .await
        .unwrap();
    let err = folders::create_folder(&ctx, &me, "/", "Team", None)
        .await
        .unwrap_err();
    assert_eq!(
        (err.status(), err.message()),
        (409, "A folder with this name already exists here")
    );
    let settings: folders::DedicationInput = serde_json::from_value(
        serde_json::json!({ "target": { "type": "group", "id": group }, "role": "EDITOR", "isolated": true }),
    )
    .unwrap();
    folders::configure_folder(&ctx, &me, "/Team", &settings)
        .await
        .unwrap();
    let access = folder_access(
        &db,
        AccessUser {
            id: &member,
            role: Role::Viewer,
        },
        "/Team",
    )
    .await
    .unwrap();
    assert!(access.can_upload && access.isolated);
    let notified: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM notification WHERE "userId" = $1"#)
        .bind(&member)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(notified, 1);

    let check = folders::check_upload_target(&db, me.access(), "/", Some("Team"))
        .await
        .unwrap();
    assert!(!check.ok && check.will_create);
    let outsider = seed.user(Role::Editor).await;
    let check = folders::check_upload_target(
        &db,
        AccessUser {
            id: &outsider,
            role: Role::Editor,
        },
        "/Team",
        None,
    )
    .await
    .unwrap();
    assert!(!check.ok);

    let file = seed.file(Some(&owner), "/Team", Visibility::Private).await;
    seed.exec(r#"UPDATE file SET "displayName" = 'r.pdf' WHERE id = $1"#, &file)
        .await;
    let twin = seed.file(Some(&owner), "/Team", Visibility::Private).await;
    seed.exec(
        r#"UPDATE file SET "displayName" = 'r (1).pdf' WHERE id = $1"#,
        &twin,
    )
    .await;
    let entries: Vec<folders::UploadEntry> = serde_json::from_value(serde_json::json!([
        { "folderPath": "/Team", "name": "r.pdf" },
        { "folderPath": "/Team", "name": "other.pdf" }
    ]))
    .unwrap();
    let conflicts = folders::find_upload_conflicts(&db, &ctx.redis, me.access(), &entries)
        .await
        .unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(
        (conflicts[0].index, conflicts[0].file_id.as_str()),
        (0, file.as_str())
    );
    assert!(conflicts[0].can_replace);
    assert_eq!(conflicts[0].taken, ["r (1).pdf"]);
}

#[sqlx::test(migrations = "../../migrations")]
async fn hard_delete_removes_rows_then_objects(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let file = seed.file(Some(&owner), "/", Visibility::Private).await;
    let prefix = format!("test-{file}");
    let (live, old, thumb) = (
        format!("{prefix}/live"),
        format!("{prefix}/v1"),
        format!("{prefix}/thumb"),
    );
    for key in [&live, &old, &thumb] {
        ctx.storage
            .put_stream(key, &b"bytes"[..], Some(5), "text/plain")
            .await
            .unwrap();
    }
    sqlx::query(r#"UPDATE file SET "objectKey" = $2, "thumbnailKey" = $3 WHERE id = $1"#)
        .bind(&file)
        .bind(&live)
        .bind(&thumb)
        .execute(&db)
        .await
        .unwrap();
    sqlx::query(
        r#"INSERT INTO file_version (id, "fileId", version, "objectKey", "mimeType", size, "uploadedAt")
        VALUES ('v1', $1, 1, $2, 'text/plain', 5, now())"#,
    )
    .bind(&file)
    .bind(&old)
    .execute(&db)
    .await
    .unwrap();
    let me = actor(&owner, Role::Viewer);

    let err = lifecycle::delete_permanently(&ctx, &me, &file).await.unwrap_err();
    assert_eq!(err.message(), "Move the file to the recycle bin first");
    lifecycle::soft_delete(&ctx, &me, &file).await.unwrap();
    lifecycle::delete_permanently(&ctx, &me, &file).await.unwrap();

    let rows: i64 =
        sqlx::query_scalar("SELECT (SELECT COUNT(*) FROM file) + (SELECT COUNT(*) FROM file_version)")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(rows, 0);
    for key in [&live, &old, &thumb] {
        assert!(ctx.storage.stat(key).await.unwrap().is_none(), "{key} removed");
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn restoring_a_version_snapshots_the_current_content(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let file = seed.file(Some(&owner), "/", Visibility::Private).await;
    let new_key = format!("test-{file}/v2");
    let replaced = ContentSwap {
        file_id: &file,
        new_object_key: &new_key,
        mime_type: "text/plain",
        size: 9,
        sha256: None,
        actor_id: &owner,
    };
    assert_eq!(replace_file_content(&ctx, &replaced).await.unwrap(), 2);
    let history = versions::list_versions(&db, POLICY, &file, Some(&owner))
        .await
        .unwrap();
    assert_eq!(history.iter().map(|v| v.version).collect::<Vec<_>>(), [1]);

    assert_eq!(
        versions::version_file_id(&db, &history[0].id).await.unwrap(),
        file
    );
    let missing = versions::version_file_id(&db, "nope").await.unwrap_err();
    assert_eq!(missing.message(), "Version not found");

    let me = actor(&owner, Role::Viewer);
    let restored = versions::restore_version(&ctx, &me, &file, &history[0].id)
        .await
        .unwrap();
    assert_eq!(restored.restored_version, 1);
    let (version, key): (i32, String) =
        sqlx::query_as(r#"SELECT version, "objectKey" FROM file WHERE id = $1"#)
            .bind(&file)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(
        (version, key.as_str()),
        (3, file.as_str()),
        "v1's object is live again as version 3"
    );
    let history = versions::list_versions(&db, POLICY, &file, Some(&owner))
        .await
        .unwrap();
    assert_eq!(history.iter().map(|v| v.version).collect::<Vec<_>>(), [2]);
    assert_eq!(history[0].mime_type, "text/plain");

    let deleted = versions::delete_version(&ctx, &me, &file, &history[0].id)
        .await
        .unwrap();
    assert_eq!(deleted.version, 2);
    let missing = versions::restore_version(&ctx, &me, &file, "nope")
        .await
        .unwrap_err();
    assert_eq!(missing.message(), "Version not found");
}

#[sqlx::test(migrations = "../../migrations")]
async fn storage_summary_counts_the_seeded_data(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Admin).await;
    for (mime, size, sha) in [
        ("image/png", 100, "aa"),
        ("image/png", 100, "aa"),
        ("application/pdf", 50, "bb"),
        ("text/x-x", 7, "cc"),
    ] {
        let id = seed.file(Some(&owner), "/", Visibility::Private).await;
        sqlx::query(r#"UPDATE file SET "mimeType" = $2, size = $3, sha256 = $4 WHERE id = $1"#)
            .bind(&id)
            .bind(mime)
            .bind(size)
            .bind(sha)
            .execute(&db)
            .await
            .unwrap();
    }
    let summary = crate::files::usage::storage_summary(&ctx, &owner, Role::Admin)
        .await
        .unwrap();
    assert_eq!(summary.usage.live, "257");
    let categories: Vec<(String, String, i64)> = summary
        .categories
        .iter()
        .map(|c| (c.label.clone(), c.bytes.clone(), c.files))
        .collect();
    assert_eq!(
        categories,
        [
            ("Images".into(), "200".into(), 2),
            ("Documents".into(), "57".into(), 2)
        ]
    );
    assert_eq!(summary.largest.len(), 4);
    assert_eq!(summary.duplicate_groups.len(), 1);
    assert_eq!(summary.reclaimable, "100");
    assert_eq!(summary.activity.len(), 30);
    assert_eq!(summary.activity.last().map(|d| d.files), Some(4));
    let admin = summary.admin.unwrap();
    assert_eq!((admin.files, admin.users, admin.bytes.as_str()), (4, 1, "257"));
    assert!(
        crate::files::usage::storage_summary(&ctx, &owner, Role::Viewer)
            .await
            .unwrap()
            .admin
            .is_none()
    );
}

#[sqlx::test(migrations = "../../migrations")]
async fn passwords_unlock_and_bulk_delete(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let other = seed.user(Role::Viewer).await;
    let file = seed.file(Some(&owner), "/", Visibility::Public).await;
    let theirs = seed.file(Some(&other), "/", Visibility::Public).await;
    let me = actor(&owner, Role::Viewer);

    let result = lifecycle::set_password(&ctx, &me, &file, Some("s3cret"))
        .await
        .unwrap();
    assert!(result.has_password);
    let reader = Some(AccessUser {
        id: &other,
        role: Role::Viewer,
    });
    let ip = crate::ids::new_cuid();
    let (wrong, cookie) = lifecycle::unlock(&ctx, reader, &ip, &file, "nope").await.unwrap();
    assert_eq!(
        (wrong.ok, wrong.message.as_deref(), cookie),
        (false, Some("Incorrect password."), None)
    );
    let (right, cookie) = lifecycle::unlock(&ctx, reader, &ip, &file, "s3cret")
        .await
        .unwrap();
    assert!(right.ok);
    assert_eq!(cookie.unwrap().name, format!("ac_file_{file}"));

    let token = lifecycle::generate_permanent_token(&ctx, &me, &file, "https://cloud.example.test/")
        .await
        .unwrap();
    assert_eq!(
        token.url,
        format!("https://cloud.example.test/api/files/p/{}", token.token)
    );
    assert_eq!(token.token.len(), 32);

    let bulk = lifecycle::bulk_soft_delete(&ctx, &me, &[file.clone(), theirs.clone(), file.clone()])
        .await
        .unwrap();
    assert_eq!(bulk.deleted, std::slice::from_ref(&file));
    assert_eq!(bulk.failed.len(), 1);
    assert_eq!(bulk.failed[0].reason, "You do not have access to this resource");

    let err = lifecycle::set_ttl(&ctx, &me, &theirs, Some("tomorrow"))
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Invalid ISO datetime");
    let err = lifecycle::recover(&ctx, &me, &file).await.unwrap_err();
    assert_eq!(err.status(), 403);
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_folder_manager_sees_what_they_manage_and_can_restore(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let manager = seed.user(Role::Viewer).await;
    let reader = seed.user(Role::Viewer).await;
    let folder = seed.folder("/team", Some(&owner), false).await;
    seed.folder_share(&folder, &manager, false, Role::Admin, None)
        .await;
    seed.folder_share(&folder, &reader, false, Role::Viewer, None)
        .await;
    let kept = seed.file(Some(&owner), "/team", Visibility::Private).await;
    seed.exec(
        r#"UPDATE file SET "accessPasswordHash" = 'hash' WHERE id = $1"#,
        &kept,
    )
    .await;
    let trashed = seed.file(Some(&owner), "/team", Visibility::Private).await;
    lifecycle::soft_delete(&ctx, &actor(&owner, Role::Viewer), &trashed)
        .await
        .unwrap();

    for (user, manages) in [(&owner, true), (&manager, true), (&reader, false)] {
        let me = actor(user, Role::Viewer);
        let page = list::list_files_page(&db, POLICY, Some(me.access()), &ListOptions::default())
            .await
            .unwrap();
        let entry = &page.buckets[0].files[0];
        assert_eq!(
            (entry.id.as_str(), entry.can_manage, entry.locked),
            (kept.as_str(), manages, !manages)
        );
        let bin = list::list_deleted_page(&db, me.access(), None, None)
            .await
            .unwrap();
        let listed: Vec<&str> = bin.files.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(
            listed,
            if manages {
                vec![trashed.as_str()]
            } else {
                Vec::new()
            }
        );
    }
    lifecycle::restore(&ctx, &actor(&manager, Role::Viewer), &trashed)
        .await
        .unwrap();
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_changes_respect_read_only_files(db: PgPool) {
    let ctx = ctx(&db).await;
    let seed = Seed::new(&db);
    let owner = seed.user(Role::Viewer).await;
    let root = seed.user(Role::Superadmin).await;
    seed.folder("/team", Some(&owner), false).await;
    seed.folder("/other", Some(&owner), false).await;
    let file = seed.file(Some(&owner), "/team/deep", Visibility::Private).await;
    seed.exec(r#"UPDATE file SET "isReadOnly" = TRUE WHERE id = $1"#, &file)
        .await;

    let me = actor(&owner, Role::Viewer);
    let refused = [
        folders::rename_folder(&ctx, &me, "/team", "crew")
            .await
            .map(|_| ()),
        folders::move_folder(&ctx, &me, "/team", "/other")
            .await
            .map(|_| ()),
        folders::delete_folder(&ctx, &me, "/team").await.map(|_| ()),
    ];
    for result in refused {
        assert_eq!(result.unwrap_err().status(), 423);
    }
    folders::rename_folder(&ctx, &actor(&root, Role::Superadmin), "/team", "crew")
        .await
        .unwrap();
    seed.exec(r#"UPDATE file SET "isReadOnly" = FALSE WHERE id = $1"#, &file)
        .await;
    let deleted = folders::delete_folder(&ctx, &me, "/crew").await.unwrap();
    assert_eq!(deleted.files_trashed, 1);
}
