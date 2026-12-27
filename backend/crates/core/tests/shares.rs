//! R7.1 / R7.3 acceptance: file grants resolve through `core::access` (GUEST cap), expired
//! grants vanish from the shared views without a sweep, and a folder share cascades to the
//! subtree until it is revoked. Runs on a fresh `#[sqlx::test]` database and the dev Redis;
//! every id is a fresh cuid and the `perm:` keys of each test are removed at the end.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, reason = "test code")]

use anticloud_core::access::{AccessUser, access_for};
use anticloud_core::error::AppErrorCode;
use anticloud_core::ids::{new_cuid, new_uuid};
use anticloud_core::model::Role;
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::AuthUser;
use anticloud_core::shares::{
    self, FolderShareInput, ShareRequest, ShareRole, ShareTarget, grant_file_role, leave_share,
};
use serde_json::json;
use sqlx::PgPool;

fn redis() -> RedisHandle {
    let url = std::env::var("TEST_REDIS_URL")
        .unwrap_or_else(|_| panic!("TEST_REDIS_URL must be set; run tests in the cargo toolbox (§8)"));
    RedisHandle::connect(&url.into()).unwrap()
}

/// A user row plus the session view of it.
async fn user(db: &PgPool, role: Role) -> AuthUser {
    let id = new_cuid();
    sqlx::query(r#"INSERT INTO "user" (id, name, email, role) VALUES ($1, $2, $3, $4)"#)
        .bind(&id)
        .bind(format!("User {id}"))
        .bind(format!("{id}@example.test"))
        .bind(role)
        .execute(db)
        .await
        .unwrap();
    AuthUser {
        id: id.clone(),
        role,
        name: format!("User {id}"),
        email: format!("{id}@example.test"),
        username: None,
        image: None,
        session_id: new_cuid(),
    }
}

async fn file(db: &PgPool, owner: &str, folder_path: &str) -> String {
    let id = new_uuid();
    sqlx::query(
        r#"INSERT INTO file (id, "displayName", "folderPath", "objectKey", "mimeType", size, "ownerId")
        VALUES ($1, 'report.pdf', $2, $1, 'application/pdf', 42, $3)"#,
    )
    .bind(&id)
    .bind(folder_path)
    .bind(owner)
    .execute(db)
    .await
    .unwrap();
    id
}

async fn group(db: &PgPool, name: &str, members: &[&str]) -> String {
    let id = new_cuid();
    sqlx::query(r#"INSERT INTO "group" (id, name) VALUES ($1, $2)"#)
        .bind(&id)
        .bind(name)
        .execute(db)
        .await
        .unwrap();
    for member in members {
        sqlx::query(r#"INSERT INTO group_member (id, "groupId", "userId") VALUES ($1, $2, $3)"#)
            .bind(new_cuid())
            .bind(&id)
            .bind(member)
            .execute(db)
            .await
            .unwrap();
    }
    id
}

/// Remove every `perm:` key mentioning one of `ids` (decisions and epochs).
async fn cleanup(redis: &RedisHandle, ids: &[&str]) {
    let mut conn = redis.conn();
    for id in ids {
        let keys: Vec<String> = ::redis::cmd("KEYS")
            .arg(format!("perm:*{id}*"))
            .query_async(&mut conn)
            .await
            .unwrap();
        if !keys.is_empty() {
            let _: i64 = ::redis::cmd("DEL")
                .arg(&keys)
                .query_async(&mut conn)
                .await
                .unwrap();
        }
    }
}

fn as_access(user: &AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: &user.id,
        role: user.role,
    }
}

const fn share(role: ShareRole) -> ShareRequest<'static> {
    ShareRequest {
        role,
        expires_at: None,
    }
}

#[sqlx::test(migrations = "../../migrations")]
async fn editor_grant_to_a_guest_resolves_to_viewer(db: PgPool) {
    let redis = redis();
    let owner = user(&db, Role::Viewer).await;
    let guest = user(&db, Role::Guest).await;
    let stranger = user(&db, Role::Viewer).await;
    let file = file(&db, &owner.id, "/").await;

    assert_eq!(
        access_for(&db, &redis, Some(as_access(&guest)), &file)
            .await
            .unwrap(),
        None
    );
    grant_file_role(
        &db,
        &redis,
        &owner,
        "203.0.113.9",
        &file,
        &guest.id,
        share(ShareRole::Editor),
    )
    .await
    .unwrap();
    assert_eq!(
        access_for(&db, &redis, Some(as_access(&guest)), &file)
            .await
            .unwrap(),
        Some(Role::Viewer)
    );

    let listed = shares::file_permissions(&db, &redis, &guest, &file)
        .await
        .unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].role, Role::Editor);
    assert_eq!(listed[0].user.role, Role::Guest);
    assert_eq!(listed[0].granted_by.as_ref().unwrap().id, owner.id);

    let message: String =
        sqlx::query_scalar(r#"SELECT message FROM notification WHERE "userId" = $1 AND type = 'SHARE'"#)
            .bind(&guest.id)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(
        message,
        format!("{} shared \"report.pdf\" with you as Editor.", owner.name)
    );
    let (actor, ip, metadata): (String, String, serde_json::Value) = sqlx::query_as(
        r#"SELECT "actorId", ip, metadata FROM audit_log WHERE action = 'role.grant_file' AND "targetId" = $1"#,
    )
    .bind(&file)
    .fetch_one(&db)
    .await
    .unwrap();
    assert_eq!((actor.as_str(), ip.as_str()), (owner.id.as_str(), "203.0.113.9"));
    assert_eq!(
        metadata,
        json!({ "targetUserId": guest.id, "role": "EDITOR", "expiresAt": null })
    );

    /* Re-granting the same tier does not notify again; the TS guards hold. */
    grant_file_role(
        &db,
        &redis,
        &owner,
        "",
        &file,
        &guest.id,
        share(ShareRole::Editor),
    )
    .await
    .unwrap();
    let notices: i64 = sqlx::query_scalar(r#"SELECT COUNT(*) FROM notification WHERE "userId" = $1"#)
        .bind(&guest.id)
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(notices, 1);
    let to_owner = grant_file_role(
        &db,
        &redis,
        &owner,
        "",
        &file,
        &owner.id,
        share(ShareRole::Viewer),
    )
    .await
    .unwrap_err();
    assert_eq!(to_owner.message(), "The owner already has full access");
    let not_admin = grant_file_role(
        &db,
        &redis,
        &stranger,
        "",
        &file,
        &guest.id,
        share(ShareRole::Viewer),
    )
    .await
    .unwrap_err();
    assert_eq!(not_admin.code(), AppErrorCode::Forbidden);
    let past = ShareRequest {
        role: ShareRole::Viewer,
        expires_at: Some("2001-01-01T00:00:00.000Z"),
    };
    let expired = grant_file_role(&db, &redis, &owner, "", &file, &guest.id, past)
        .await
        .unwrap_err();
    assert_eq!(expired.message(), "Expiry must be in the future");

    shares::revoke_file_role(&db, &redis, &owner, "", &file, &guest.id)
        .await
        .unwrap();
    assert_eq!(
        access_for(&db, &redis, Some(as_access(&guest)), &file)
            .await
            .unwrap(),
        None
    );

    cleanup(&redis, &[&owner.id, &guest.id, &stranger.id, &file]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn expired_grants_drop_out_of_the_shared_views_without_a_sweep(db: PgPool) {
    let redis = redis();
    let owner = user(&db, Role::Viewer).await;
    let me = user(&db, Role::Viewer).await;
    let live = file(&db, &owner.id, "/").await;
    let lapsed = file(&db, &owner.id, "/").await;
    let team = group(&db, "Team", &[&me.id]).await;

    grant_file_role(&db, &redis, &owner, "", &live, &me.id, share(ShareRole::Viewer))
        .await
        .unwrap();
    grant_file_role(&db, &redis, &owner, "", &lapsed, &me.id, share(ShareRole::Viewer))
        .await
        .unwrap();
    /* A grant that expired a second ago: only the SQL clock decides. */
    sqlx::query(
        r#"UPDATE file_permission SET "expiresAt" = (now() AT TIME ZONE 'UTC') - interval '1 second'
        WHERE "fileId" = $1"#,
    )
    .bind(&lapsed)
    .execute(&db)
    .await
    .unwrap();
    /* A higher group grant on the live file wins over the direct one. */
    sqlx::query(
        r#"INSERT INTO file_group_permission (id, "fileId", "groupId", role, "grantedById")
        VALUES ($1, $2, $3, 'EDITOR', $4)"#,
    )
    .bind(new_cuid())
    .bind(&live)
    .bind(&team)
    .bind(&owner.id)
    .execute(&db)
    .await
    .unwrap();

    let with_me = shares::list_shared_with_me(&db, as_access(&me)).await.unwrap();
    assert_eq!(with_me.len(), 1);
    assert_eq!(with_me[0].file_id, live);
    assert_eq!(with_me[0].role, Role::Editor);
    assert_eq!(with_me[0].via_group.as_deref(), Some("Team"));
    assert_eq!(with_me[0].size, "42");
    assert_eq!(with_me[0].owner.as_deref(), Some(owner.name.as_str()));

    let by_me = shares::list_shared_by_me(&db, &owner.id).await.unwrap();
    assert_eq!(by_me.len(), 1);
    assert_eq!(
        (by_me[0].file_id.as_str(), by_me[0].people, by_me[0].groups),
        (live.as_str(), 1, 1)
    );

    leave_share(&db, &redis, &me, "", &live).await.unwrap();
    let left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'role.leave_file'")
        .fetch_one(&db)
        .await
        .unwrap();
    assert_eq!(left, 1);
    leave_share(&db, &redis, &me, "", &live).await.unwrap();
    let left_again: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'role.leave_file'")
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(left_again, 1);

    cleanup(&redis, &[&owner.id, &me.id, &live, &lapsed]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn folder_share_cascades_to_the_subtree_until_revoked(db: PgPool) {
    let redis = redis();
    let owner = user(&db, Role::Viewer).await;
    let friend = user(&db, Role::Viewer).await;
    let file = file(&db, &owner.id, "/a/b/c").await;
    let friend_access = Some(as_access(&friend));

    /* Cached as "no access" first, so the share must invalidate it. */
    assert_eq!(access_for(&db, &redis, friend_access, &file).await.unwrap(), None);

    /* `/a` has no folder row yet: the owner of every file inside may still share it. */
    let input = FolderShareInput {
        path: "a/",
        target_type: ShareTarget::User,
        target_id: &friend.id,
        share: share(ShareRole::Viewer),
    };
    shares::share_folder(&db, &redis, &owner, "", input)
        .await
        .unwrap();
    assert_eq!(
        access_for(&db, &redis, friend_access, &file).await.unwrap(),
        Some(Role::Viewer)
    );

    let folder_owner: Option<String> =
        sqlx::query_scalar(r#"SELECT "ownerId" FROM folder WHERE path = '/a'"#)
            .fetch_one(&db)
            .await
            .unwrap();
    assert_eq!(folder_owner.as_deref(), Some(owner.id.as_str()));
    let with_me = shares::list_folders_shared_with_me(&db, as_access(&friend))
        .await
        .unwrap();
    assert_eq!(with_me.len(), 1);
    assert_eq!((with_me[0].path.as_str(), with_me[0].role), ("/a", Role::Viewer));

    let listed = shares::list_folder_shares(&db, &owner, "/a").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].kind, ShareTarget::User);
    assert_eq!(listed[0].target_id, friend.id);
    assert_eq!(listed[0].detail.as_deref(), Some(friend.email.as_str()));
    let denied = shares::list_folder_shares(&db, &friend, "/a").await.unwrap_err();
    assert_eq!(denied.message(), "You cannot manage this folder");

    shares::revoke_folder_share(&db, &redis, &owner, "", &listed[0].id)
        .await
        .unwrap();
    assert_eq!(access_for(&db, &redis, friend_access, &file).await.unwrap(), None);
    let audited: Vec<String> =
        sqlx::query_scalar(r#"SELECT action FROM audit_log WHERE "targetId" = '/a' ORDER BY "createdAt""#)
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(audited, ["folder.share", "folder.unshare"]);

    cleanup(&redis, &[&owner.id, &friend.id, &file]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn group_folder_share_notifies_members_but_not_the_sharer(db: PgPool) {
    let redis = redis();
    let owner = user(&db, Role::Viewer).await;
    let member = user(&db, Role::Viewer).await;
    let file = file(&db, &owner.id, "/team").await;
    let team = group(&db, "Crew", &[&owner.id, &member.id]).await;

    let input = FolderShareInput {
        path: "/team",
        target_type: ShareTarget::Group,
        target_id: &team,
        share: share(ShareRole::Editor),
    };
    shares::share_folder(&db, &redis, &owner, "", input)
        .await
        .unwrap();

    let notified: Vec<(String, String)> =
        sqlx::query_as(r#"SELECT "userId", message FROM notification ORDER BY "userId""#)
            .fetch_all(&db)
            .await
            .unwrap();
    assert_eq!(
        notified,
        [(
            member.id.clone(),
            format!("{} shared the folder \"team\" with Crew as Editor.", owner.name)
        )]
    );
    assert_eq!(
        access_for(&db, &redis, Some(as_access(&member)), &file)
            .await
            .unwrap(),
        Some(Role::Editor)
    );
    let listed = shares::list_folder_shares(&db, &owner, "/team").await.unwrap();
    assert_eq!(listed[0].detail.as_deref(), Some("2 members"));

    cleanup(&redis, &[&owner.id, &member.id, &file]).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn a_file_in_an_isolated_folder_is_shared_only_with_people_who_can_open_it(db: PgPool) {
    let redis = redis();
    let owner = user(&db, Role::Viewer).await;
    let guest = user(&db, Role::Viewer).await;
    let team = group(&db, "Team", &[&owner.id, &guest.id]).await;
    let id = file(&db, &owner.id, "/vault/deep").await;
    let grant =
        async || grant_file_role(&db, &redis, &owner, "", &id, &guest.id, share(ShareRole::Viewer)).await;
    let team_grant = async || {
        let input = anticloud_core::groups::GroupGrantInput {
            group_id: &team,
            role: anticloud_core::groups::ShareRole::Viewer,
            expires_at: None,
        };
        anticloud_core::groups::grant_group_role(&db, &redis, &owner, "", &id, input).await
    };
    grant().await.unwrap();
    assert_eq!(
        shares::list_shared_with_me(&db, as_access(&guest))
            .await
            .unwrap()
            .len(),
        1
    );

    let folder = new_cuid();
    sqlx::query(r#"INSERT INTO folder (id, path, name, "ownerId", isolated) VALUES ($1, '/vault', 'vault', $2, TRUE)"#)
        .bind(&folder)
        .bind(&owner.id)
        .execute(&db)
        .await
        .unwrap();
    assert!(
        shares::list_shared_with_me(&db, as_access(&guest))
            .await
            .unwrap()
            .is_empty(),
        "an older grant no longer opens the file, so it is not listed"
    );
    assert_eq!(grant().await.unwrap_err().code(), AppErrorCode::BadRequest);
    assert_eq!(team_grant().await.unwrap_err().code(), AppErrorCode::BadRequest);

    sqlx::query(
        r#"INSERT INTO folder_permission (id, "folderId", "groupId", role) VALUES ($1, $2, $3, 'VIEWER')"#,
    )
    .bind(new_cuid())
    .bind(&folder)
    .bind(&team)
    .execute(&db)
    .await
    .unwrap();
    grant().await.unwrap();
    team_grant().await.unwrap();
    assert_eq!(
        shares::list_shared_with_me(&db, as_access(&guest))
            .await
            .unwrap()
            .len(),
        1
    );
    cleanup(&redis, &[&owner.id, &guest.id, &id]).await;
}
