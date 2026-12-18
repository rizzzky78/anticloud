//! Checksum-based duplicate detection (R5.5; port of `lib/duplicates.ts` and
//! `actions/duplicates.ts`). Only files the caller can read are ever reported, so duplicates
//! never leak other users' files.

use serde::Serialize;
use sqlx::{PgPool, QueryBuilder};

use crate::access::{AccessUser, push_accessible_files, require};
use crate::error::{AppError, AppResult};
use crate::model::Role;
use crate::redis::RedisHandle;

/// A readable file with the same content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, sqlx::FromRow, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// Folder path.
    pub folder_path: String,
    /// Owner's name.
    pub owner_name: Option<String>,
}

/// `{ sha256, duplicates }` of a file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FileIntegrity {
    /// Hex SHA-256 of the current content, `null` when never hashed.
    pub sha256: Option<String>,
    /// Readable live files with the same hash (at most 10), oldest first.
    pub duplicates: Vec<DuplicateFile>,
}

/// Readable live files with `sha256`, excluding `exclude_id` (`findDuplicates`), oldest first,
/// at most `limit`. Pass `""` as `exclude_id` to exclude nothing (TS `excludeId ?? ""`). The
/// upload route calls it with the new file's id and a limit of 3; the integrity view with 10.
pub async fn find_duplicates(
    db: &PgPool,
    user: AccessUser<'_>,
    sha256: &str,
    exclude_id: &str,
    limit: i64,
) -> AppResult<Vec<DuplicateFile>> {
    let mut qb = QueryBuilder::new(
        r#"SELECT f.id, f."displayName" AS display_name, f."folderPath" AS folder_path, u.name AS owner_name
        FROM file f LEFT JOIN "user" u ON u.id = f."ownerId" WHERE f.sha256 = "#,
    );
    qb.push_bind(sha256.to_owned())
        .push(" AND f.id <> ")
        .push_bind(exclude_id.to_owned())
        .push(" AND ");
    push_accessible_files(&mut qb, Some(user));
    qb.push(r#" ORDER BY f."createdAt" ASC LIMIT "#).push_bind(limit);
    Ok(qb.build_query_as().fetch_all(db).await?)
}

/// Checksum and readable duplicates of a file the caller can read (`getFileIntegrity`).
pub async fn file_integrity(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
) -> AppResult<FileIntegrity> {
    require(db, redis, Some(user), file_id, Role::Guest).await?;
    let sha256 = sqlx::query_scalar!("SELECT sha256 FROM file WHERE id = $1", file_id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    let Some(sha256) = sha256 else {
        return Ok(FileIntegrity {
            sha256: None,
            duplicates: Vec::new(),
        });
    };
    let duplicates = find_duplicates(db, user, &sha256, file_id, 10).await?;
    Ok(FileIntegrity {
        sha256: Some(sha256),
        duplicates,
    })
}

/// A file of a duplicate group.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct GroupFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// Folder path.
    pub folder_path: String,
}

/// Identical live files of one owner (`DuplicateGroup`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DuplicateGroup {
    /// Shared hash.
    pub sha256: String,
    /// Size of one copy, as a decimal string.
    pub size: String,
    /// Bytes reclaimable by keeping one copy, as a decimal string.
    pub wasted: String,
    /// The copies, oldest first.
    pub files: Vec<GroupFile>,
}

/// Groups of identical live files owned by `owner_id`, most wasteful first
/// (`listOwnDuplicateGroups`).
pub async fn list_own_duplicate_groups(
    db: &PgPool,
    owner_id: &str,
    limit: i64,
) -> AppResult<Vec<DuplicateGroup>> {
    let groups = sqlx::query!(
        r#"SELECT f.sha256 AS "sha256!", MAX(f.size) AS "size!", COUNT(*) AS "copies!"
        FROM file f
        WHERE f."ownerId" = $1 AND f."deletedAt" IS NULL AND f.sha256 IS NOT NULL AND f.sha256 <> ''
        GROUP BY f.sha256 HAVING COUNT(*) > 1
        ORDER BY MAX(f.size) * (COUNT(*) - 1) DESC
        LIMIT $2"#,
        owner_id,
        limit
    )
    .fetch_all(db)
    .await?;
    if groups.is_empty() {
        return Ok(Vec::new());
    }
    let hashes: Vec<String> = groups.iter().map(|g| g.sha256.clone()).collect();
    let files = sqlx::query!(
        r#"SELECT id, "displayName" AS display_name, "folderPath" AS folder_path, sha256 AS "sha256!"
        FROM file WHERE "ownerId" = $1 AND "deletedAt" IS NULL AND sha256 = ANY($2) ORDER BY "createdAt" ASC"#,
        owner_id,
        &hashes
    )
    .fetch_all(db)
    .await?;
    Ok(groups
        .into_iter()
        .map(|g| DuplicateGroup {
            size: g.size.to_string(),
            wasted: (i128::from(g.size) * i128::from(g.copies - 1)).to_string(),
            files: files
                .iter()
                .filter(|f| f.sha256 == g.sha256)
                .map(|f| GroupFile {
                    id: f.id.clone(),
                    display_name: f.display_name.clone(),
                    folder_path: f.folder_path.clone(),
                })
                .collect(),
            sha256: g.sha256,
        })
        .collect())
}
