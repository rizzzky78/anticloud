//! R7.2 groups: CRUD, membership, managers and group file grants against a fresh
//! `#[sqlx::test]` database and the dev Redis (`TEST_REDIS_URL`). Ids are fresh cuids, and the
//! perm keys of every test id are removed at the end.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use ::redis::AsyncCommands as _;
use anticloud_core::access::{AccessUser, access_for};
use anticloud_core::error::AppErrorCode;
use anticloud_core::groups::{self, GroupGrantInput, ShareRole};
use anticloud_core::ids::{new_cuid, new_uuid};
use anticloud_core::model::Role;
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::AuthUser;
use serde_json::{Value, json};
use sqlx::PgPool;

const IP: &str = "203.0.113.7";

fn redis() -> RedisHandle {
    let url = std::env::var("TEST_REDIS_URL")
        .unwrap_or_else(|_| panic!("TEST_REDIS_URL must be set; run tests in the cargo toolbox (§8)"));
    RedisHandle::connect(&url.into()).unwrap()
}

/// A user row plus the session view of it.
async fn user(db: &PgPool, role: &str) -> AuthUser {
    let id = new_cuid();
    sqlx::query(r#"INSERT INTO "user" (id, name, email, role) VALUES ($1, $2, $3, $4::"Role")"#)
        .bind(&id)
        .bind(format!("User {id}"))
        .bind(format!("{id}@example.test"))
        .bind(role)
        .execute(db)
        .await
        .unwrap();
    AuthUser {
        role: serde_json::from_value(json!(role)).unwrap(),
        name: format!("User {id}"),
        email: format!("{id}@example.test"),
        username: None,
        image: None,
        session_id: new_cuid(),
        id,
    }
}

async fn file(db: &PgPool, owner: &AuthUser) -> String {
    let id = new_uuid();
    sqlx::query(
        r#"INSERT INTO "file" (id, "displayName", "objectKey", "mimeType", size, "ownerId")
        VALUES ($1, 'report.pdf', $1, 'application/pdf', 1, $2)"#,
    )
    .bind(&id)
    .bind(&owner.id)
    .execute(db)
    .await
    .unwrap();
    id
}

fn access(user: &AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: &user.id,
        role: user.role,
    }
}

/// Audit rows of a target in insertion order (`ctid`: the table is append-only here, and
/// millisecond `createdAt` values can tie).
async fn audit_actions(db: &PgPool, target: &str) -> Vec<(String, Value)> {
    sqlx::query_as(r#"SELECT action, metadata FROM audit_log WHERE "targetId" = $1 ORDER BY ctid"#)
        .bind(target)
        .fetch_all(db)
        .await
        .unwrap()
}

async fn notifications(db: &PgPool, user_id: &str) -> Vec<(String, String)> {
    sqlx::query_as(r#"SELECT type, message FROM notification WHERE "userId" = $1 ORDER BY ctid"#)
        .bind(user_id)
        .fetch_all(db)
        .await
        .unwrap()
}

async fn epoch(redis: &RedisHandle, kind: &str, id: &str) -> Option<String> {
    redis.conn().get(format!("perm:epoch:{kind}:{id}")).await.unwrap()
}

/// Remove every perm key (epochs and decisions) naming one of `ids`.
async fn cleanup(redis: &RedisHandle, ids: &[&str]) {
    let mut conn = redis.conn();
    for id in ids {
        let keys: Vec<String> = conn.keys(format!("perm:*{id}*")).await.unwrap();
        if !keys.is_empty() {
            let _: i64 = conn.del(keys).await.unwrap();
        }
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_manager_can_add_members_but_not_delete_the_group(db: PgPool) {
    let redis = redis();
    let admin = user(&db, "ADMIN").await;
    let manager = user(&db, "VIEWER").await;
    let member = user(&db, "VIEWER").await;
    let outsider = user(&db, "VIEWER").await;

    let group = groups::create_group(&db, &admin, IP, "  Ops  ", Some("  "))
        .await
        .unwrap()
        .group_id;
    groups::add_group_member(&db, &redis, &admin, IP, &group, &manager.id)
        .await
        .unwrap();
    groups::set_group_manager(&db, &admin, IP, &group, &manager.id, true)
        .await
        .unwrap();

    groups::add_group_member(&db, &redis, &manager, IP, &group, &member.id)
        .await
        .unwrap();
    // Adding an existing member is a silent no-op.
    groups::add_group_member(&db, &redis, &manager, IP, &group, &member.id)
        .await
        .unwrap();
    assert_eq!(
        notifications(&db, &member.id).await,
        vec![(
            "GROUP".to_owned(),
            format!("{} added you to the group \"Ops\".", manager.name)
        )]
    );

    let err = groups::delete_group(&db, &redis, &manager, IP, &group)
        .await
        .unwrap_err();
    assert_eq!(err.code(), AppErrorCode::Forbidden);
    assert_eq!(err.message(), "Only administrators can delete groups");

    let err = groups::add_group_member(&db, &redis, &outsider, IP, &group, &outsider.id)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Only group managers can do this");
    let err = groups::add_group_member(&db, &redis, &manager, IP, &group, "nobody")
        .await
        .unwrap_err();
    assert_eq!(err.message(), "User not found");
    let err = groups::set_group_manager(&db, &manager, IP, &group, &outsider.id, true)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Member not found");

    let detail = groups::get_group(&db, &manager, &group).await.unwrap();
    assert_eq!(detail.summary.name, "Ops");
    assert_eq!(detail.summary.description, None);
    assert_eq!(detail.summary.member_count, 2);
    assert!(detail.summary.is_member && detail.summary.is_manager && detail.can_manage);
    assert_eq!(detail.members[0].user_id, manager.id, "managers first");
    assert!(detail.members[0].joined_at.ends_with('Z'));
    let seen_by_outsider = groups::get_group(&db, &outsider, &group).await.unwrap();
    assert!(!seen_by_outsider.summary.is_member && !seen_by_outsider.can_manage);

    let listed = groups::list_groups(&db, &member.id, None, None, 100)
        .await
        .unwrap();
    let ops = listed.groups.iter().find(|g| g.id == group).unwrap();
    assert!(ops.is_member && !ops.is_manager);
    assert_eq!(ops.member_count, 2);

    let actions: Vec<_> = audit_actions(&db, &group)
        .await
        .into_iter()
        .map(|(a, _)| a)
        .collect();
    assert_eq!(
        actions,
        [
            "group.create",
            "group.member_add",
            "group.member_manager",
            "group.member_add"
        ]
    );
    cleanup(&redis, &[&manager.id, &member.id]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn removing_a_member_revokes_group_access_on_the_next_request(db: PgPool) {
    let redis = redis();
    let admin = user(&db, "ADMIN").await;
    let owner = user(&db, "VIEWER").await;
    let member = user(&db, "VIEWER").await;
    let leaver = user(&db, "VIEWER").await;
    let file = file(&db, &owner).await;

    let group = groups::create_group(&db, &admin, IP, "Readers", None)
        .await
        .unwrap()
        .group_id;
    for id in [&member.id, &leaver.id] {
        groups::add_group_member(&db, &redis, &admin, IP, &group, id)
            .await
            .unwrap();
    }
    let grant = GroupGrantInput {
        group_id: &group,
        role: ShareRole::Editor,
        expires_at: None,
    };
    groups::grant_group_role(&db, &redis, &owner, IP, &file, grant)
        .await
        .unwrap();

    // Warm the cache, then remove: the next decision must not come from the stale entry.
    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        Some(Role::Editor)
    );
    assert_eq!(
        access_for(&db, &redis, Some(access(&leaver)), &file)
            .await
            .unwrap(),
        Some(Role::Editor)
    );
    let before = epoch(&redis, "u", &member.id).await;
    groups::remove_group_member(&db, &redis, &admin, IP, &group, &member.id)
        .await
        .unwrap();
    assert_ne!(epoch(&redis, "u", &member.id).await, before, "user epoch bumped");
    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        None
    );

    // Leaving needs no manage rights and is audited as a leave.
    groups::remove_group_member(&db, &redis, &leaver, IP, &group, &leaver.id)
        .await
        .unwrap();
    assert_eq!(
        access_for(&db, &redis, Some(access(&leaver)), &file)
            .await
            .unwrap(),
        None
    );
    // Removing someone else does.
    let err = groups::remove_group_member(&db, &redis, &leaver, IP, &group, &admin.id)
        .await
        .unwrap_err();
    assert_eq!(err.code(), AppErrorCode::Forbidden);

    let actions: Vec<_> = audit_actions(&db, &group)
        .await
        .into_iter()
        .map(|(a, _)| a)
        .collect();
    assert_eq!(
        &actions[actions.len() - 2..],
        ["group.member_remove", "group.leave"]
    );
    cleanup(&redis, &[&file, &member.id, &leaver.id]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn group_grants_notify_bump_the_file_epoch_and_revoke(db: PgPool) {
    let redis = redis();
    let admin = user(&db, "ADMIN").await;
    let owner = user(&db, "VIEWER").await;
    let manager = user(&db, "VIEWER").await;
    let member = user(&db, "VIEWER").await;
    let file = file(&db, &owner).await;
    let group = groups::create_group(&db, &admin, IP, "Team", Some("The team"))
        .await
        .unwrap()
        .group_id;
    for id in [&owner.id, &manager.id, &member.id] {
        groups::add_group_member(&db, &redis, &admin, IP, &group, id)
            .await
            .unwrap();
    }
    let grant = |role, expires_at| GroupGrantInput {
        group_id: &group,
        role,
        expires_at,
    };

    let before = epoch(&redis, "f", &file).await;
    groups::grant_group_role(&db, &redis, &owner, IP, &file, grant(ShareRole::Viewer, None))
        .await
        .unwrap();
    assert_ne!(epoch(&redis, "f", &file).await, before, "file epoch bumped");
    let shared = |role: &str| {
        (
            "SHARE".to_owned(),
            format!("{} shared \"report.pdf\" with Team as {role}.", owner.name),
        )
    };
    let after_member = notifications(&db, &member.id).await;
    assert_eq!(after_member.last(), Some(&shared("Viewer")));
    assert!(
        !notifications(&db, &owner.id)
            .await
            .iter()
            .any(|(kind, _)| kind == "SHARE"),
        "the actor and owner are not told"
    );

    // Same level again: no new notification. A level change: one more.
    let expiry =
        (chrono::Utc::now() + chrono::Duration::days(1)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    groups::grant_group_role(
        &db,
        &redis,
        &owner,
        IP,
        &file,
        grant(ShareRole::Viewer, Some(&expiry)),
    )
    .await
    .unwrap();
    assert_eq!(notifications(&db, &member.id).await.len(), after_member.len());
    groups::grant_group_role(
        &db,
        &redis,
        &owner,
        IP,
        &file,
        grant(ShareRole::Admin, Some(&expiry)),
    )
    .await
    .unwrap();
    assert_eq!(
        notifications(&db, &member.id).await.last(),
        Some(&shared("Manager"))
    );

    let listed = groups::file_group_grants(&db, &file).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].group_name, "Team");
    assert_eq!(listed[0].member_count, 3);
    assert_eq!(listed[0].role, Role::Admin);
    assert_eq!(listed[0].expires_at.as_deref(), Some(expiry.as_str()));
    assert_eq!(listed[0].granted_by.as_deref(), Some(owner.name.as_str()));

    let err = groups::grant_group_role(
        &db,
        &redis,
        &owner,
        IP,
        &file,
        grant(ShareRole::Viewer, Some("2000-01-01T00:00:00.000Z")),
    )
    .await
    .unwrap_err();
    assert_eq!(err.message(), "Expiry must be in the future");
    let missing = GroupGrantInput {
        group_id: "nope",
        role: ShareRole::Viewer,
        expires_at: None,
    };
    let err = groups::grant_group_role(&db, &redis, &owner, IP, &file, missing)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Group not found");

    // An expired grant is hidden from the list.
    sqlx::query(r#"UPDATE file_group_permission SET "expiresAt" = '2000-01-01' WHERE "fileId" = $1"#)
        .bind(&file)
        .execute(&db)
        .await
        .unwrap();
    assert_eq!(groups::file_group_grants(&db, &file).await.unwrap(), []);

    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        None
    );
    groups::grant_group_role(&db, &redis, &owner, IP, &file, grant(ShareRole::Viewer, None))
        .await
        .unwrap();
    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        Some(Role::Viewer)
    );
    let before = epoch(&redis, "f", &file).await;
    groups::revoke_group_role(&db, &redis, &owner, IP, &file, &group)
        .await
        .unwrap();
    assert_ne!(epoch(&redis, "f", &file).await, before);
    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        None
    );
    // Revoking again changes nothing and records nothing.
    groups::revoke_group_role(&db, &redis, &owner, IP, &file, &group)
        .await
        .unwrap();

    let audit = audit_actions(&db, &file).await;
    let actions: Vec<_> = audit.iter().map(|(a, _)| a.as_str()).collect();
    assert_eq!(
        actions,
        [
            "role.grant_group",
            "role.grant_group",
            "role.grant_group",
            "role.grant_group",
            "role.revoke_group"
        ]
    );
    assert_eq!(
        audit[0].1,
        json!({ "groupId": group, "role": "VIEWER", "expiresAt": null })
    );
    assert_eq!(audit[1].1["expiresAt"], json!(expiry));
    assert_eq!(audit[4].1, json!({ "groupId": group }));
    cleanup(&redis, &[&file, &owner.id, &manager.id, &member.id]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn names_are_unique_and_editing_needs_manage_rights(db: PgPool) {
    let admin = user(&db, "SUPERADMIN").await;
    let viewer = user(&db, "VIEWER").await;

    let err = groups::create_group(&db, &viewer, IP, "Nope", None)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Only administrators can create groups");
    let err = groups::create_group(&db, &admin, IP, " x ", None)
        .await
        .unwrap_err();
    assert_eq!(err.code(), AppErrorCode::BadRequest);

    let a = groups::create_group(&db, &admin, IP, "Alpha", None)
        .await
        .unwrap()
        .group_id;
    groups::create_group(&db, &admin, IP, "Beta", None).await.unwrap();
    let err = groups::create_group(&db, &admin, IP, "Alpha", None)
        .await
        .unwrap_err();
    assert_eq!(err.code(), AppErrorCode::Conflict);
    assert_eq!(err.message(), "A group with this name already exists");
    let err = groups::update_group(&db, &admin, IP, &a, "Beta", None)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "A group with this name already exists");
    let err = groups::update_group(&db, &viewer, IP, &a, "Gamma", None)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Only group managers can do this");
    let err = groups::update_group(&db, &admin, IP, "missing", "Gamma", None)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Group not found");

    groups::update_group(&db, &admin, IP, &a, " Gamma ", Some(" desc "))
        .await
        .unwrap();
    let detail = groups::get_group(&db, &viewer, &a).await.unwrap();
    assert_eq!(
        (
            detail.summary.name.as_str(),
            detail.summary.description.as_deref()
        ),
        ("Gamma", Some("desc"))
    );
    let audit = audit_actions(&db, &a).await;
    assert_eq!(audit[1], ("group.update".to_owned(), json!({ "name": "Gamma" })));
}

#[sqlx::test(migrations = "../../migrations")]
async fn deleting_a_group_drops_every_derived_access(db: PgPool) {
    let redis = redis();
    let admin = user(&db, "ADMIN").await;
    let owner = user(&db, "VIEWER").await;
    let member = user(&db, "VIEWER").await;
    let file = file(&db, &owner).await;
    let group = groups::create_group(&db, &admin, IP, "Doomed", None)
        .await
        .unwrap()
        .group_id;
    groups::add_group_member(&db, &redis, &admin, IP, &group, &member.id)
        .await
        .unwrap();
    let grant = GroupGrantInput {
        group_id: &group,
        role: ShareRole::Viewer,
        expires_at: None,
    };
    groups::grant_group_role(&db, &redis, &owner, IP, &file, grant)
        .await
        .unwrap();
    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        Some(Role::Viewer)
    );

    let file_epoch = epoch(&redis, "f", &file).await;
    groups::delete_group(&db, &redis, &admin, IP, &group)
        .await
        .unwrap();
    assert_ne!(epoch(&redis, "f", &file).await, file_epoch);
    assert_eq!(
        access_for(&db, &redis, Some(access(&member)), &file)
            .await
            .unwrap(),
        None
    );
    let err = groups::delete_group(&db, &redis, &admin, IP, &group)
        .await
        .unwrap_err();
    assert_eq!(err.message(), "Group not found");

    let audit = audit_actions(&db, &group).await;
    assert_eq!(
        audit.last().unwrap(),
        &(
            "group.delete".to_owned(),
            json!({ "name": "Doomed", "members": 1 })
        )
    );
    cleanup(&redis, &[&file, &member.id]).await;
}
