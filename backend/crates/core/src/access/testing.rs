//! Test fixtures for the access layer: seed rows on a `#[sqlx::test]` database and connect
//! to the dev Redis.
//!
//! Enums are bound as text with a cast: binding `Role`/`Visibility` directly fails with
//! `TypeNotFound` (sqlx looks the mixed-case type names up unquoted).

use secrecy::SecretString;
use sqlx::{AssertSqlSafe, PgPool};

use crate::access::cache::role_name;
use crate::ids::new_cuid;
use crate::model::{Role, Timestamp, Visibility};
use crate::redis::RedisHandle;

/// Redis of the dev compose project (`TEST_REDIS_URL`).
pub(crate) fn redis() -> RedisHandle {
    let url = std::env::var("TEST_REDIS_URL").unwrap_or_else(|_| "redis://redis:6379".to_owned());
    RedisHandle::connect(&SecretString::from(url)).unwrap()
}

/// Row inserts on one test database; every method returns the new row's id.
pub(crate) struct Seed<'a> {
    db: &'a PgPool,
}

impl<'a> Seed<'a> {
    pub(crate) fn new(db: &'a PgPool) -> Self {
        Self { db }
    }

    pub(crate) fn db(&self) -> &PgPool {
        self.db
    }

    pub(crate) async fn user(&self, role: Role) -> String {
        let id = new_cuid();
        sqlx::query(
            r#"INSERT INTO "user" (id, name, email, role) VALUES ($1, $1, $1 || '@test', $2::"Role")"#,
        )
        .bind(&id)
        .bind(role_name(role))
        .execute(self.db)
        .await
        .unwrap();
        id
    }

    pub(crate) async fn group(&self, members: &[&str]) -> String {
        let id = new_cuid();
        sqlx::query(r#"INSERT INTO "group" (id, name) VALUES ($1, $1)"#)
            .bind(&id)
            .execute(self.db)
            .await
            .unwrap();
        for member in members {
            sqlx::query(r#"INSERT INTO group_member (id, "groupId", "userId") VALUES ($1, $2, $3)"#)
                .bind(new_cuid())
                .bind(&id)
                .bind(member)
                .execute(self.db)
                .await
                .unwrap();
        }
        id
    }

    pub(crate) async fn folder(&self, path: &str, owner: Option<&str>, isolated: bool) -> String {
        let id = new_cuid();
        let name = path.rsplit('/').next().unwrap_or_default();
        sqlx::query(
            r#"INSERT INTO folder (id, path, name, "ownerId", isolated) VALUES ($1, $2, $3, $4, $5)"#,
        )
        .bind(&id)
        .bind(path)
        .bind(name)
        .bind(owner)
        .bind(isolated)
        .execute(self.db)
        .await
        .unwrap();
        id
    }

    /// Dedicate a folder to one user (`group` = false) or a group.
    pub(crate) async fn dedicate(&self, folder: &str, target: &str, group: bool, role: Role) {
        let column = if group {
            r#""dedicatedGroupId""#
        } else {
            r#""dedicatedUserId""#
        };
        sqlx::query(AssertSqlSafe(format!(
            r#"UPDATE folder SET {column} = $2, "dedicatedRole" = $3::"Role" WHERE id = $1"#
        )))
        .bind(folder)
        .bind(target)
        .bind(role_name(role))
        .execute(self.db)
        .await
        .unwrap();
    }

    /// Share a folder with one user (`group` = false) or a group.
    pub(crate) async fn folder_share(
        &self,
        folder: &str,
        target: &str,
        group: bool,
        role: Role,
        expires_at: Option<Timestamp>,
    ) {
        let column = if group { r#""groupId""# } else { r#""userId""# };
        sqlx::query(AssertSqlSafe(format!(
            r#"INSERT INTO folder_permission (id, "folderId", {column}, role, "expiresAt") VALUES ($1, $2, $3, $4::"Role", $5)"#
        )))
        .bind(new_cuid())
        .bind(folder)
        .bind(target)
        .bind(role_name(role))
        .bind(expires_at)
        .execute(self.db)
        .await
        .unwrap();
    }

    pub(crate) async fn file(
        &self,
        owner: Option<&str>,
        folder_path: &str,
        visibility: Visibility,
    ) -> String {
        let id = new_cuid();
        sqlx::query(
            r#"INSERT INTO file (id, "ownerId", "displayName", "folderPath", "objectKey", "mimeType", size, visibility)
            VALUES ($1, $2, 'f.txt', $3, $1, 'text/plain', 1, $4::"Visibility")"#,
        )
        .bind(&id)
        .bind(owner)
        .bind(folder_path)
        .bind(if visibility == Visibility::Public { "PUBLIC" } else { "PRIVATE" })
        .execute(self.db)
        .await
        .unwrap();
        id
    }

    pub(crate) async fn file_grant(&self, file: &str, user: &str, role: Role, expires_at: Option<Timestamp>) {
        sqlx::query(
            r#"INSERT INTO file_permission (id, "fileId", "userId", role, "expiresAt") VALUES ($1, $2, $3, $4::"Role", $5)"#,
        )
        .bind(new_cuid())
        .bind(file)
        .bind(user)
        .bind(role_name(role))
        .bind(expires_at)
        .execute(self.db)
        .await
        .unwrap();
    }

    pub(crate) async fn group_file_grant(
        &self,
        file: &str,
        group: &str,
        role: Role,
        expires_at: Option<Timestamp>,
    ) {
        sqlx::query(
            r#"INSERT INTO file_group_permission (id, "fileId", "groupId", role, "expiresAt")
            VALUES ($1, $2, $3, $4::"Role", $5)"#,
        )
        .bind(new_cuid())
        .bind(file)
        .bind(group)
        .bind(role_name(role))
        .bind(expires_at)
        .execute(self.db)
        .await
        .unwrap();
    }

    pub(crate) async fn mention(&self, file: &str, user: &str) {
        sqlx::query(r#"INSERT INTO file_mention (id, "fileId", "mentionedUserId") VALUES ($1, $2, $3)"#)
            .bind(new_cuid())
            .bind(file)
            .bind(user)
            .execute(self.db)
            .await
            .unwrap();
    }

    /// Run a statement whose first parameter is `id` (flags, soft-delete, expiry).
    pub(crate) async fn exec(&self, sql: &'static str, id: &str) {
        sqlx::query(sql).bind(id).execute(self.db).await.unwrap();
    }
}

/// A `Ctx` whose pool is the `#[sqlx::test]` database, on the dev Redis and MinIO (bucket
/// `anticloud-test`, created on first use).
pub(crate) async fn ctx(db: &PgPool) -> crate::ctx::Ctx {
    let env = |name: &str, fallback: &str| std::env::var(name).unwrap_or_else(|_| fallback.to_owned());
    let map: std::collections::HashMap<String, String> = [
        ("DATABASE_URL", env("DATABASE_URL", "postgres://unused")),
        ("REDIS_URL", env("TEST_REDIS_URL", "redis://redis:6379")),
        ("MINIO_ENDPOINT", env("TEST_MINIO_ENDPOINT", "minio")),
        ("MINIO_PORT", env("TEST_MINIO_PORT", "9000")),
        ("MINIO_ACCESS_KEY", env("TEST_MINIO_ACCESS_KEY", "anticloud-dev")),
        (
            "MINIO_SECRET_KEY",
            env("TEST_MINIO_SECRET_KEY", "anticloud-dev-secret"),
        ),
        ("MINIO_BUCKET", "anticloud-test".to_owned()),
        (
            "BETTER_AUTH_SECRET",
            "test-better-auth-secret-0123456789abcdef".to_owned(),
        ),
        ("BETTER_AUTH_URL", "http://localhost:3070".to_owned()),
        ("APP_URL", "http://localhost:3070".to_owned()),
        ("CRON_SECRET", "test-cron-secret-0123".to_owned()),
        (
            "INTERNAL_API_SECRET",
            "test-internal-secret-0123456789abcdef".to_owned(),
        ),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_owned(), v))
    .collect();
    let config = crate::config::Config::from_map(&map).unwrap();
    let ctx = crate::ctx::Ctx::connect(config, 5).unwrap();
    ctx.storage.ensure_bucket().await.unwrap();
    crate::ctx::Ctx {
        db: db.clone(),
        ..ctx
    }
}
