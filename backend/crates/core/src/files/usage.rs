//! Storage dashboard data (R5.5; port of `usageByCategory`, `usageByOwner` in `lib/quota.ts`
//! and the queries of `app/(app)/storage/page.tsx`). Byte counts are decimal strings, as
//! the page serialises them for its client charts.

use serde::Serialize;
use sqlx::PgPool;

use crate::ctx::Ctx;
use crate::duplicates::{DuplicateGroup, list_own_duplicate_groups};
use crate::error::AppResult;
use crate::model::Role;
use crate::quota::get_quota_status;

/// Live storage of one file category.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct CategoryUsage {
    /// `Images`, `Videos`, `Audio`, `Documents`, `Archives` or `Other`.
    pub label: String,
    /// Bytes.
    pub bytes: String,
    /// Live files.
    pub files: i64,
}

/// Usage donut of the caller.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct UsageTotals {
    /// Live files.
    pub live: String,
    /// Recycle bin.
    pub trash: String,
    /// Version history.
    pub versions: String,
    /// Sum of the three.
    pub total: String,
    /// Effective quota, `null` = unlimited.
    pub quota: Option<String>,
}

/// One of the caller's largest files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LargeFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// MIME type.
    pub mime_type: String,
    /// Size in bytes.
    pub size: String,
    /// Folder path.
    pub folder_path: String,
}

/// Uploads of one day.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DayActivity {
    /// `YYYY-MM-DD`.
    pub day: String,
    /// Files uploaded.
    pub files: i64,
    /// Bytes uploaded.
    pub bytes: String,
}

/// One of the heaviest users (admin view).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct TopUser {
    /// User id.
    pub id: String,
    /// Name, `Unknown` when the account is gone.
    pub name: String,
    /// Live + trash + versions bytes.
    pub bytes: String,
}

/// System-wide numbers for admins.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdminUsage {
    /// Live storage by category, every owner.
    pub system_categories: Vec<CategoryUsage>,
    /// The ten heaviest owners.
    pub top: Vec<TopUser>,
    /// Live files.
    pub files: i64,
    /// Accounts.
    pub users: i64,
    /// Every stored byte (files incl. trash, plus versions).
    pub bytes: String,
}

/// Everything the storage page shows (`GET /api/v1/storage/summary`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct StorageSummary {
    /// The caller's usage and quota.
    pub usage: UsageTotals,
    /// The caller's live storage by category.
    pub categories: Vec<CategoryUsage>,
    /// The caller's ten largest live files.
    pub largest: Vec<LargeFile>,
    /// The caller's duplicate groups.
    pub duplicate_groups: Vec<DuplicateGroup>,
    /// Bytes reclaimable by removing duplicate copies.
    pub reclaimable: String,
    /// Uploads per day over the last 30 days, zero-filled.
    pub activity: Vec<DayActivity>,
    /// System view, admins and superadmins only.
    pub admin: Option<AdminUsage>,
}

/// Live storage by category for one owner, or everyone (`usageByCategory`).
pub async fn usage_by_category(db: &PgPool, owner_id: Option<&str>) -> AppResult<Vec<CategoryUsage>> {
    let rows = sqlx::query!(
        r#"SELECT
            CASE
                WHEN f."mimeType" LIKE 'image/%' THEN 'Images'
                WHEN f."mimeType" LIKE 'video/%' THEN 'Videos'
                WHEN f."mimeType" LIKE 'audio/%' THEN 'Audio'
                WHEN f."mimeType" = 'application/pdf'
                    OR f."mimeType" LIKE 'text/%'
                    OR f."mimeType" LIKE 'application/vnd.openxmlformats-officedocument%'
                    OR f."mimeType" LIKE 'application/vnd.oasis.opendocument%'
                    OR f."mimeType" IN ('application/msword', 'application/vnd.ms-excel',
                        'application/vnd.ms-powerpoint', 'application/rtf')
                    THEN 'Documents'
                WHEN f."mimeType" IN ('application/zip', 'application/gzip', 'application/x-gzip',
                        'application/x-7z-compressed', 'application/x-rar-compressed', 'application/vnd.rar',
                        'application/x-tar', 'application/x-bzip2', 'application/x-xz')
                    THEN 'Archives'
                ELSE 'Other'
            END AS "category!",
            COUNT(*) AS "files!",
            COALESCE(SUM(f.size), 0)::bigint AS "bytes!"
        FROM file f
        WHERE f."deletedAt" IS NULL AND ($1::text IS NULL OR f."ownerId" = $1)
        GROUP BY 1
        ORDER BY 3 DESC"#,
        owner_id
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|r| CategoryUsage {
            label: r.category,
            bytes: r.bytes.to_string(),
            files: r.files,
        })
        .collect())
}

/// The storage page for `user_id`, plus the system view when `role` is ADMIN or above.
pub async fn storage_summary(ctx: &Ctx, user_id: &str, role: Role) -> AppResult<StorageSummary> {
    let db = &ctx.db;
    let status = get_quota_status(db, &ctx.redis, ctx.config.default_storage_quota_mb, user_id).await?;
    let largest = sqlx::query!(
        r#"SELECT id, "displayName" AS display_name, "mimeType" AS mime_type, size, "folderPath" AS folder_path
        FROM file WHERE "ownerId" = $1 AND "deletedAt" IS NULL ORDER BY size DESC LIMIT 10"#,
        user_id
    )
    .fetch_all(db)
    .await?
    .into_iter()
    .map(|f| LargeFile {
        id: f.id,
        display_name: f.display_name,
        mime_type: f.mime_type,
        size: f.size.to_string(),
        folder_path: f.folder_path,
    })
    .collect();
    let duplicate_groups = list_own_duplicate_groups(db, user_id, 20).await?;
    let reclaimable = sqlx::query_scalar!(
        r#"SELECT COALESCE(SUM(g.wasted), 0)::bigint AS "bytes!" FROM (
            SELECT MAX(size) * (COUNT(*) - 1) AS wasted FROM file
            WHERE "ownerId" = $1 AND "deletedAt" IS NULL AND sha256 IS NOT NULL AND sha256 <> ''
            GROUP BY sha256 HAVING COUNT(*) > 1
        ) g"#,
        user_id
    )
    .fetch_one(db)
    .await?;
    let activity = sqlx::query!(
        r#"SELECT to_char(d.day, 'YYYY-MM-DD') AS "day!", COUNT(f.id) AS "files!",
            COALESCE(SUM(f.size), 0)::bigint AS "bytes!"
        FROM generate_series((current_date - 29)::timestamp, current_date::timestamp, interval '1 day') AS d(day)
        LEFT JOIN file f ON f."ownerId" = $1 AND f."deletedAt" IS NULL
            AND f."createdAt" >= d.day AND f."createdAt" < d.day + interval '1 day'
        GROUP BY d.day ORDER BY d.day"#,
        user_id
    )
    .fetch_all(db)
    .await?
    .into_iter()
    .map(|d| DayActivity { day: d.day, files: d.files, bytes: d.bytes.to_string() })
    .collect();
    let usage = status.usage;
    Ok(StorageSummary {
        usage: UsageTotals {
            live: usage.live.to_string(),
            trash: usage.trash.to_string(),
            versions: usage.versions.to_string(),
            total: usage.total.to_string(),
            quota: status.quota.map(|q| q.to_string()),
        },
        categories: usage_by_category(db, Some(user_id)).await?,
        largest,
        duplicate_groups,
        reclaimable: reclaimable.to_string(),
        activity,
        admin: if role.at_least(Role::Admin) {
            Some(admin_usage(db).await?)
        } else {
            None
        },
    })
}

/// The admin half of the page (`usageByOwner` + system totals).
async fn admin_usage(db: &PgPool) -> AppResult<AdminUsage> {
    let top = sqlx::query!(
        r#"SELECT t.owner_id AS "owner_id!", SUM(t.bytes)::bigint AS "bytes!", u.name AS "name?"
        FROM (
            SELECT f."ownerId" AS owner_id, f.size AS bytes FROM file f WHERE f."ownerId" IS NOT NULL
            UNION ALL
            SELECT f."ownerId", v.size FROM file_version v JOIN file f ON f.id = v."fileId"
            WHERE f."ownerId" IS NOT NULL
        ) t LEFT JOIN "user" u ON u.id = t.owner_id
        GROUP BY t.owner_id, u.name
        ORDER BY 2 DESC
        LIMIT 10"#
    )
    .fetch_all(db)
    .await?
    .into_iter()
    .map(|r| TopUser {
        id: r.owner_id,
        name: r.name.unwrap_or_else(|| "Unknown".to_owned()),
        bytes: r.bytes.to_string(),
    })
    .collect();
    let totals = sqlx::query!(
        r#"SELECT
            (SELECT COUNT(*) FROM file WHERE "deletedAt" IS NULL) AS "files!",
            (SELECT COUNT(*) FROM "user") AS "users!",
            ((SELECT COALESCE(SUM(size), 0) FROM file) + (SELECT COALESCE(SUM(size), 0) FROM file_version))::bigint
                AS "bytes!""#
    )
    .fetch_one(db)
    .await?;
    Ok(AdminUsage {
        system_categories: usage_by_category(db, None).await?,
        top,
        files: totals.files,
        users: totals.users,
        bytes: totals.bytes.to_string(),
    })
}
