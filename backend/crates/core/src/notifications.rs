//! Notification listing and read state (R6.3; port of `actions/notifications.ts`).
//!
//! Every function is scoped to the caller's own rows: ownership is part of each `WHERE`, so
//! a caller can never read or mark someone else's notification.

use chrono::Utc;
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;

use crate::access::{AccessUser, filter_accessible};
use crate::error::{AppError, AppResult};
use crate::search::iso;

/// The file a notification points at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
}

/// One notification as listed (`getNotifications` row).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationItem {
    /// Notification id.
    pub id: String,
    /// Kind (`MENTION`, `SHARE`, ...).
    #[serde(rename = "type")]
    pub kind: String,
    /// Rendered message.
    pub message: String,
    /// When it was read (ISO-8601), `null` while unread.
    pub read_at: Option<String>,
    /// When it was created (ISO-8601).
    pub created_at: String,
    /// Related file, if it still exists.
    pub file: Option<NotificationFile>,
}

/// One page of notifications, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPage {
    /// The page.
    pub notifications: Vec<NotificationItem>,
    /// Pass back as `cursor` for the next page; absent on the last page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

/// Listing parameters (`getNotificationsSchema`, already validated by the caller).
#[derive(Debug, Clone, Default)]
pub struct ListNotifications {
    /// Only rows with `readAt IS NULL`.
    pub unread_only: bool,
    /// Page size, 1..=100.
    pub limit: u16,
    /// Id of the last notification of the previous page.
    pub cursor: Option<String>,
}

/// The caller's notifications, newest first, keyset-paginated on `(createdAt, id)`.
///
/// The cursor is the last row's id, like Prisma's `cursor` + `skip: 1`: rows strictly after
/// it in the ordering. An unknown cursor yields an empty page (Prisma does the same). Unlike
/// Prisma, a cursor row that no longer matches the filter (read meanwhile, with
/// `unreadOnly`) does not make the next page skip one extra row.
///
/// A file the caller can no longer open is left out of its row: its current name is not theirs
/// to see any more, and the link would lead nowhere.
pub async fn list(
    db: &PgPool,
    user: AccessUser<'_>,
    params: &ListNotifications,
) -> AppResult<NotificationPage> {
    let limit = usize::from(params.limit);
    let rows = sqlx::query!(
        r#"SELECT n.id, n.type AS kind, n.message, n."readAt" AS read_at, n."createdAt" AS created_at,
                  f.id AS "file_id?", f."displayName" AS "file_display_name?"
           FROM notification n
           LEFT JOIN "file" f ON f.id = n."fileId"
           WHERE n."userId" = $1
             AND (NOT $2 OR n."readAt" IS NULL)
             AND ($3::text IS NULL OR (n."createdAt", n.id) < (
                   SELECT c."createdAt", c.id FROM notification c WHERE c.id = $3))
           ORDER BY n."createdAt" DESC, n.id DESC
           LIMIT $4"#,
        user.id,
        params.unread_only,
        params.cursor,
        i64::from(params.limit) + 1,
    )
    .fetch_all(db)
    .await?;

    let has_more = rows.len() > limit;
    let file_ids: Vec<String> = rows.iter().filter_map(|row| row.file_id.clone()).collect();
    let readable = filter_accessible(db, Some(user), &file_ids).await?;
    let notifications: Vec<NotificationItem> = rows
        .into_iter()
        .take(limit)
        .map(|row| NotificationItem {
            id: row.id,
            kind: row.kind,
            message: row.message,
            read_at: row.read_at.map(iso),
            created_at: iso(row.created_at),
            file: row
                .file_id
                .filter(|id| readable.contains(id))
                .zip(row.file_display_name)
                .map(|(id, display_name)| NotificationFile { id, display_name }),
        })
        .collect();
    let next_cursor = if has_more {
        notifications.last().map(|n| n.id.clone())
    } else {
        None
    };
    Ok(NotificationPage {
        notifications,
        next_cursor,
    })
}

/// Mark one of the caller's notifications read (`markAsRead`). Idempotent; `404` when the
/// caller has no notification with that id.
pub async fn mark_read(db: &PgPool, user_id: &str, notification_id: &str) -> AppResult<()> {
    let updated = sqlx::query!(
        r#"UPDATE notification SET "readAt" = $3
           WHERE id = $1 AND "userId" = $2 AND "readAt" IS NULL"#,
        notification_id,
        user_id,
        Utc::now().naive_utc(),
    )
    .execute(db)
    .await?
    .rows_affected();
    if updated == 0 {
        let exists = sqlx::query_scalar!(
            r#"SELECT EXISTS (SELECT 1 FROM notification WHERE id = $1 AND "userId" = $2) AS "exists!""#,
            notification_id,
            user_id,
        )
        .fetch_one(db)
        .await?;
        if !exists {
            return Err(AppError::not_found("Notification not found"));
        }
    }
    Ok(())
}

/// Mark every unread notification of the caller read (`markAllRead`); returns how many.
pub async fn mark_all_read(db: &PgPool, user_id: &str) -> AppResult<u64> {
    Ok(sqlx::query!(
        r#"UPDATE notification SET "readAt" = $2 WHERE "userId" = $1 AND "readAt" IS NULL"#,
        user_id,
        Utc::now().naive_utc(),
    )
    .execute(db)
    .await?
    .rows_affected())
}

/// Unread notifications of the caller (`getUnreadCount`).
pub async fn unread_count(db: &PgPool, user_id: &str) -> AppResult<i64> {
    Ok(sqlx::query_scalar!(
        r#"SELECT count(*) AS "count!" FROM notification WHERE "userId" = $1 AND "readAt" IS NULL"#,
        user_id,
    )
    .fetch_one(db)
    .await?)
}
