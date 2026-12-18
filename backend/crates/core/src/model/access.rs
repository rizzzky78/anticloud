//! Authorization tables: `file_permission`, `group`, `group_member`, `file_group_permission`,
//! `folder`, `folder_permission`.

use sqlx::PgExecutor;

use super::{Role, Timestamp};
use crate::error::AppResult;

/// One `file_permission` row: a direct file grant to one user.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FilePermission {
    /// cuid primary key.
    pub id: String,
    /// The file.
    pub file_id: String,
    /// The grantee.
    pub user_id: String,
    /// Granted level.
    pub role: Role,
    /// Who granted it.
    pub granted_by_id: Option<String>,
    /// Expiry of a time-limited grant.
    pub expires_at: Option<Timestamp>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl FilePermission {
    /// Load a grant by id. Doubles as the compile-time schema guard for `file_permission` (R1.3):
    /// it names every column, so a renamed, retyped or dropped column fails `cargo sqlx prepare`.
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "fileId" AS file_id, "userId" AS user_id, role AS "role: Role",
                "grantedById" AS granted_by_id, "expiresAt" AS expires_at,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM file_permission WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `"group"` row: a named set of users.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Group {
    /// cuid primary key.
    pub id: String,
    /// Unique name.
    pub name: String,
    /// Free-text description.
    pub description: Option<String>,
    /// Creator.
    pub created_by_id: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl Group {
    /// Load a group by id; also the schema guard for `"group"` (see [`FilePermission::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, name, description, "createdById" AS created_by_id,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM "group" WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `group_member` row.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct GroupMember {
    /// cuid primary key.
    pub id: String,
    /// The group.
    pub group_id: String,
    /// The member.
    pub user_id: String,
    /// Whether the member may manage the member list.
    pub is_manager: bool,
    /// Creation time.
    pub created_at: Timestamp,
}

impl GroupMember {
    /// Load a membership by id; also the schema guard for `group_member` (see
    /// [`FilePermission::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "groupId" AS group_id, "userId" AS user_id, "isManager" AS is_manager,
                "createdAt" AS created_at
            FROM group_member WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `file_group_permission` row: a file grant to a whole group.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FileGroupPermission {
    /// cuid primary key.
    pub id: String,
    /// The file.
    pub file_id: String,
    /// The grantee group.
    pub group_id: String,
    /// Granted level.
    pub role: Role,
    /// Who granted it.
    pub granted_by_id: Option<String>,
    /// Expiry of a time-limited grant.
    pub expires_at: Option<Timestamp>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl FileGroupPermission {
    /// Load a group grant by id; also the schema guard for `file_group_permission` (see
    /// [`FilePermission::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "fileId" AS file_id, "groupId" AS group_id, role AS "role: Role",
                "grantedById" AS granted_by_id, "expiresAt" AS expires_at,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM file_group_permission WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `folder` row: a first-class folder (owner, dedicated workspace, isolation, shares).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Folder {
    /// cuid primary key.
    pub id: String,
    /// Normalised, globally unique path (`/a/b`).
    pub path: String,
    /// Last path segment.
    pub name: String,
    /// Owner.
    pub owner_id: Option<String>,
    /// Dedicated user (exclusive with `dedicated_group_id`).
    pub dedicated_user_id: Option<String>,
    /// Dedicated group (exclusive with `dedicated_user_id`).
    pub dedicated_group_id: Option<String>,
    /// Level the dedicated user or group gets inside.
    pub dedicated_role: Role,
    /// Whether the subtree is hidden from everyone but the folder's own audience.
    pub isolated: bool,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl Folder {
    /// Load a folder by id; also the schema guard for `folder` (see [`FilePermission::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, path, name, "ownerId" AS owner_id, "dedicatedUserId" AS dedicated_user_id,
                "dedicatedGroupId" AS dedicated_group_id, "dedicatedRole" AS "dedicated_role: Role",
                isolated, "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM folder WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `folder_permission` row: a folder share to one user or one group, inherited by the
/// subtree.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct FolderPermission {
    /// cuid primary key.
    pub id: String,
    /// The folder.
    pub folder_id: String,
    /// Grantee user (exclusive with `group_id`).
    pub user_id: Option<String>,
    /// Grantee group (exclusive with `user_id`).
    pub group_id: Option<String>,
    /// Granted level.
    pub role: Role,
    /// Expiry of a time-limited share.
    pub expires_at: Option<Timestamp>,
    /// Who granted it.
    pub granted_by_id: Option<String>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time.
    pub updated_at: Timestamp,
}

impl FolderPermission {
    /// Load a folder share by id; also the schema guard for `folder_permission` (see
    /// [`FilePermission::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "folderId" AS folder_id, "userId" AS user_id, "groupId" AS group_id,
                role AS "role: Role", "expiresAt" AS expires_at, "grantedById" AS granted_by_id,
                "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM folder_permission WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}
