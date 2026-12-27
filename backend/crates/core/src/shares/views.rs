//! Shared views (R7.1; port of `lib/shares.ts`): files and folders shared with a user, and
//! the files a user shares out.
//!
//! Expired grants, links and files are filtered in SQL against the current time, so a share
//! disappears the moment it expires instead of waiting for the maintenance sweep.

use serde::Serialize;
use sqlx::PgPool;

use crate::access::{AccessUser, filter_accessible};
use crate::error::AppResult;
use crate::model::Role;
use crate::shares::common::{highest_per_key, iso};

/// A file someone shared with the current user (`SharedWithMeEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedWithMeEntry {
    /// File id.
    pub file_id: String,
    /// File name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes as a decimal string (TS serialises the `BigInt`).
    pub size: String,
    /// Granted tier (as stored, before any GUEST cap).
    pub role: Role,
    /// Grant expiry (ISO 8601).
    pub expires_at: Option<String>,
    /// Last change of the grant (ISO 8601).
    pub shared_at: String,
    /// Grantor's name.
    pub shared_by: Option<String>,
    /// File owner's name.
    pub owner: Option<String>,
    /// Group name when the access comes from a group share.
    pub via_group: Option<String>,
}

/// A file the current user owns that is shared with people or by link (`SharedByMeEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedByMeEntry {
    /// File id.
    pub file_id: String,
    /// File name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes as a decimal string.
    pub size: String,
    /// Live per-user grants.
    pub people: i64,
    /// Live group grants.
    pub groups: i64,
    /// Unrevoked, unexpired share links.
    pub active_links: i64,
    /// Last change of the file (ISO 8601).
    pub updated_at: String,
}

/// A folder shared with the current user, directly or through a group (`SharedFolderEntry`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedFolderEntry {
    /// Folder path.
    pub path: String,
    /// Folder name.
    pub name: String,
    /// Granted tier.
    pub role: Role,
    /// Group name when the share reaches the user through a group.
    pub via_group: Option<String>,
    /// Grantor's name.
    pub shared_by: Option<String>,
    /// Folder owner's name.
    pub owner: Option<String>,
    /// Share expiry (ISO 8601).
    pub expires_at: Option<String>,
}

/// The tier a grant really gives: a system `GUEST` can only view, whatever the grant says
/// (`access::resolve_access`).
fn effective_role(user: AccessUser<'_>, granted: Role) -> Role {
    if user.role == Role::Guest {
        Role::Viewer
    } else {
        granted
    }
}

/// Live, unexpired grants to `user_id`, direct or through a group, newest first
/// (`listSharedWithMe`). A file reachable several ways is listed once at its highest tier;
/// direct grants win ties. Each source is capped at 500 rows, as in TS. Files in an isolated
/// folder the user is kept out of are left out: their grant does not open them.
#[tracing::instrument(skip_all)]
pub async fn list_shared_with_me(db: &PgPool, user: AccessUser<'_>) -> AppResult<Vec<SharedWithMeEntry>> {
    /* `source` keeps direct grants ahead of group grants for the tie rule. */
    let rows = sqlx::query!(
        r#"SELECT file_id AS "file_id!", display_name AS "display_name!", mime_type AS "mime_type!",
            size AS "size!", role AS "role!: Role", expires_at, shared_at AS "shared_at!",
            shared_by, owner, via_group
        FROM (
            (SELECT 0 AS source, f.id AS file_id, f."displayName" AS display_name,
                f."mimeType" AS mime_type, f.size, p.role, p."expiresAt" AS expires_at,
                p."updatedAt" AS shared_at, g.name AS shared_by, o.name AS owner,
                NULL::text AS via_group
            FROM file_permission p
            JOIN file f ON f.id = p."fileId"
            LEFT JOIN "user" g ON g.id = p."grantedById"
            LEFT JOIN "user" o ON o.id = f."ownerId"
            WHERE p."userId" = $1
                AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))
                AND f."deletedAt" IS NULL
                AND (f."expiresAt" IS NULL OR f."expiresAt" > (now() AT TIME ZONE 'UTC'))
            ORDER BY p."updatedAt" DESC
            LIMIT 500)
            UNION ALL
            (SELECT 1 AS source, f.id, f."displayName", f."mimeType", f.size, p.role,
                p."expiresAt", p."updatedAt", g.name, o.name, gr.name
            FROM file_group_permission p
            JOIN "group" gr ON gr.id = p."groupId"
            JOIN file f ON f.id = p."fileId"
            LEFT JOIN "user" g ON g.id = p."grantedById"
            LEFT JOIN "user" o ON o.id = f."ownerId"
            WHERE EXISTS (
                    SELECT 1 FROM group_member m WHERE m."groupId" = p."groupId" AND m."userId" = $1)
                AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))
                AND f."deletedAt" IS NULL
                AND (f."expiresAt" IS NULL OR f."expiresAt" > (now() AT TIME ZONE 'UTC'))
                AND (f."ownerId" IS NULL OR f."ownerId" <> $1)
            ORDER BY p."updatedAt" DESC
            LIMIT 500)
        ) grants
        ORDER BY source, shared_at DESC"#,
        user.id
    )
    .fetch_all(db)
    .await?;

    let entries = rows.into_iter().map(|r| {
        (
            r.shared_at,
            SharedWithMeEntry {
                file_id: r.file_id,
                display_name: r.display_name,
                mime_type: r.mime_type,
                size: r.size.to_string(),
                role: effective_role(user, r.role),
                expires_at: r.expires_at.map(iso),
                shared_at: iso(r.shared_at),
                shared_by: r.shared_by,
                owner: r.owner,
                via_group: r.via_group,
            },
        )
    });
    let mut kept = highest_per_key(entries, |(_, e)| (e.file_id.clone(), e.role));
    kept.sort_by(|(a, _), (b, _)| b.cmp(a));
    let ids: Vec<String> = kept.iter().map(|(_, entry)| entry.file_id.clone()).collect();
    let readable = filter_accessible(db, Some(user), &ids).await?;
    Ok(kept
        .into_iter()
        .map(|(_, entry)| entry)
        .filter(|entry| readable.contains(&entry.file_id))
        .collect())
}

/// Files owned by `user_id` that have a live grant (user or group) or an active share link,
/// most recently changed first, at most 500 (`listSharedByMe`).
#[tracing::instrument(skip_all)]
pub async fn list_shared_by_me(db: &PgPool, user_id: &str) -> AppResult<Vec<SharedByMeEntry>> {
    let rows = sqlx::query!(
        r#"SELECT file_id AS "file_id!", display_name AS "display_name!", mime_type AS "mime_type!",
            size AS "size!", updated_at AS "updated_at!", people AS "people!", groups AS "groups!",
            active_links AS "active_links!"
        FROM (
            SELECT f.id AS file_id, f."displayName" AS display_name, f."mimeType" AS mime_type,
                f.size, f."updatedAt" AS updated_at,
                (SELECT COUNT(*) FROM file_permission p WHERE p."fileId" = f.id
                    AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))) AS people,
                (SELECT COUNT(*) FROM file_group_permission p WHERE p."fileId" = f.id
                    AND (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))) AS groups,
                (SELECT COUNT(*) FROM share_link l WHERE l."fileId" = f.id AND l."revokedAt" IS NULL
                    AND (l."expiresAt" IS NULL OR l."expiresAt" > (now() AT TIME ZONE 'UTC'))) AS active_links
            FROM file f
            WHERE f."ownerId" = $1
                AND f."deletedAt" IS NULL
                AND (f."expiresAt" IS NULL OR f."expiresAt" > (now() AT TIME ZONE 'UTC'))
        ) shared
        WHERE people > 0 OR groups > 0 OR active_links > 0
        ORDER BY updated_at DESC
        LIMIT 500"#,
        user_id
    )
    .fetch_all(db)
    .await?;

    Ok(rows
        .into_iter()
        .map(|r| SharedByMeEntry {
            file_id: r.file_id,
            display_name: r.display_name,
            mime_type: r.mime_type,
            size: r.size.to_string(),
            people: r.people,
            groups: r.groups,
            active_links: r.active_links,
            updated_at: iso(r.updated_at),
        })
        .collect())
}

/// Folder shares reaching `user` (directly or through a group) on folders they do not own,
/// one entry per folder at its highest tier, newest share first, from at most 200 shares
/// (`listFoldersSharedWithMe`).
#[tracing::instrument(skip_all)]
pub async fn list_folders_shared_with_me(
    db: &PgPool,
    user: AccessUser<'_>,
) -> AppResult<Vec<SharedFolderEntry>> {
    let rows = sqlx::query!(
        r#"SELECT fo.path, fo.name, p.role AS "role: Role", gr.name AS "via_group?",
            g.name AS "shared_by?", o.name AS "owner?", p."expiresAt" AS expires_at
        FROM folder_permission p
        JOIN folder fo ON fo.id = p."folderId"
        LEFT JOIN "group" gr ON gr.id = p."groupId"
        LEFT JOIN "user" g ON g.id = p."grantedById"
        LEFT JOIN "user" o ON o.id = fo."ownerId"
        WHERE (p."expiresAt" IS NULL OR p."expiresAt" > (now() AT TIME ZONE 'UTC'))
            AND (p."userId" = $1 OR EXISTS (
                SELECT 1 FROM group_member m WHERE m."groupId" = p."groupId" AND m."userId" = $1))
            AND (fo."ownerId" IS NULL OR fo."ownerId" <> $1)
        ORDER BY p."updatedAt" DESC
        LIMIT 200"#,
        user.id
    )
    .fetch_all(db)
    .await?;

    let entries = rows.into_iter().map(|r| SharedFolderEntry {
        path: r.path,
        name: r.name,
        role: effective_role(user, r.role),
        via_group: r.via_group,
        shared_by: r.shared_by,
        owner: r.owner,
        expires_at: r.expires_at.map(iso),
    });
    Ok(highest_per_key(entries, |e| (e.path.clone(), e.role)))
}
