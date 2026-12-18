//! Write gates (R3.5; port of `lib/file-access.ts`).
//!
//! Managing a file (config, sharing, delete) needs ADMIN on it; changing its content (new
//! version, restore) needs EDITOR; and a read-only file refuses content changes from
//! everyone but a superadmin. Config changes such as clearing the read-only flag itself go
//! through [`assert_write_access`] only, so a file's managers can still unlock it.

use sqlx::PgPool;

use crate::access::cache::require;
use crate::access::resolve::AccessUser;
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::model::{File, Role};
use crate::redis::RedisHandle;

/// Load a file and require manage-level (ADMIN) access (`assertWriteAccess`).
/// Soft-deleted files are `404` unless `allow_soft_deleted` (recovery flows).
pub async fn assert_write_access(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
    allow_soft_deleted: bool,
) -> AppResult<File> {
    let file = load(db, file_id, allow_soft_deleted).await?;
    require(db, redis, Some(user), file_id, Role::Admin).await?;
    Ok(file)
}

/// Load a live file and require EDITOR access to change its content (`assertEditAccess`).
pub async fn assert_edit_access(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
) -> AppResult<File> {
    let file = load(db, file_id, false).await?;
    require(db, redis, Some(user), file_id, Role::Editor).await?;
    Ok(file)
}

/// `423 READ_ONLY` when the file is read-only and the caller is not a superadmin
/// (`assertNotReadOnly`).
pub fn assert_not_read_only(is_read_only: bool, role: Role) -> AppResult<()> {
    if is_read_only && role != Role::Superadmin {
        return Err(AppError::new(AppErrorCode::ReadOnly, "This file is read-only"));
    }
    Ok(())
}

/// The file row, `404` when missing or (unless allowed) soft-deleted.
async fn load(db: &PgPool, file_id: &str, allow_soft_deleted: bool) -> AppResult<File> {
    File::find(db, file_id)
        .await?
        .filter(|file| allow_soft_deleted || file.deleted_at.is_none())
        .ok_or_else(|| AppError::not_found("File not found"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::access::testing::{Seed, redis};
    use crate::model::Visibility;

    #[test]
    fn read_only_blocks_everyone_but_superadmin() {
        for role in [
            Role::Superadmin,
            Role::Admin,
            Role::Editor,
            Role::Viewer,
            Role::Guest,
        ] {
            assert!(assert_not_read_only(false, role).is_ok());
        }
        assert!(assert_not_read_only(true, Role::Superadmin).is_ok());
        for role in [Role::Admin, Role::Editor, Role::Viewer, Role::Guest] {
            let err = assert_not_read_only(true, role).unwrap_err();
            assert_eq!(err.code(), AppErrorCode::ReadOnly);
            assert_eq!(err.status(), 423);
            assert_eq!(err.message(), "This file is read-only");
        }
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn read_only_file_rejects_editor_writes_but_allows_admin_config(db: PgPool) {
        let redis = redis();
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let editor = seed.user(Role::Viewer).await;
        let file = seed.file(Some(&owner), "/", Visibility::Private).await;
        seed.file_grant(&file, &editor, Role::Editor, None).await;
        seed.exec(r#"UPDATE file SET "isReadOnly" = true WHERE id = $1"#, &file)
            .await;

        /* The editor passes the access gate but the read-only gate refuses the write. */
        let editor_user = AccessUser {
            id: &editor,
            role: Role::Viewer,
        };
        let loaded = assert_edit_access(&db, &redis, editor_user, &file).await.unwrap();
        let err = assert_not_read_only(loaded.is_read_only, editor_user.role).unwrap_err();
        assert_eq!(err.status(), 423);
        /* Config changes need ADMIN only: the owner may clear the flag. */
        let owner_user = AccessUser {
            id: &owner,
            role: Role::Viewer,
        };
        assert!(
            assert_write_access(&db, &redis, owner_user, &file, false)
                .await
                .unwrap()
                .is_read_only
        );
        let err = assert_write_access(&db, &redis, editor_user, &file, false)
            .await
            .err()
            .unwrap();
        assert_eq!(err.status(), 403);
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn soft_deleted_files_are_hidden_unless_recovering(db: PgPool) {
        let redis = redis();
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let file = seed.file(Some(&owner), "/", Visibility::Private).await;
        seed.exec(
            r#"UPDATE file SET "deletedAt" = (now() AT TIME ZONE 'UTC') WHERE id = $1"#,
            &file,
        )
        .await;
        let user = AccessUser {
            id: &owner,
            role: Role::Viewer,
        };

        assert_eq!(
            assert_write_access(&db, &redis, user, &file, false)
                .await
                .err()
                .unwrap()
                .status(),
            404
        );
        assert_eq!(
            assert_edit_access(&db, &redis, user, &file)
                .await
                .err()
                .unwrap()
                .status(),
            404
        );
        assert!(assert_write_access(&db, &redis, user, &file, true).await.is_ok());
    }
}
