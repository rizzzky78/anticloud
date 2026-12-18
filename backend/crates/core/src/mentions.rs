//! File mentions (R6.4; port of `actions/mentions.ts`).
//!
//! Only file managers (`ADMIN` level or above) mention or unmention users. On a
//! mention-restricted file the mention is the access grant itself, so every change
//! invalidates the mentioned user's cached decision for the file.

use chrono::Utc;
use serde_json::json;
use sqlx::PgPool;

use crate::access::{self, AccessUser};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::Role;
use crate::notify::{NotificationKind, NotifyInput, notify};
use crate::redis::RedisHandle;
use crate::search::{invalidate_user_search_cache, update_search_vector};

/// The acting user: access identity plus the display name used in the notification.
#[derive(Debug, Clone, Copy)]
pub struct Actor<'a> {
    /// User id.
    pub id: &'a str,
    /// System role.
    pub role: Role,
    /// Display name (`session.user.name`).
    pub name: &'a str,
}

impl<'a> Actor<'a> {
    fn access(self) -> AccessUser<'a> {
        AccessUser {
            id: self.id,
            role: self.role,
        }
    }
}

/// Search refresh and audit shared by both operations.
async fn after_change(
    db: &PgPool,
    redis: &RedisHandle,
    actor: Actor<'_>,
    file_id: &str,
    mentioned_user_id: &str,
    action: AuditAction,
    ip: &str,
) -> AppResult<()> {
    update_search_vector(db, file_id).await?;
    invalidate_user_search_cache(redis).await?;
    audit::record(
        db,
        AuditEntry::new(action)
            .actor(actor.id)
            .target(AuditTarget::File, file_id)
            .ip(ip)
            .metadata(json!({ "mentionedUserId": mentioned_user_id })),
    )
    .await;
    Ok(())
}

/// Mention a user on a file (`addMention`). Re-mentioning refreshes the author and notifies
/// again; mentioning yourself sends no notification.
pub async fn add_mention(
    db: &PgPool,
    redis: &RedisHandle,
    actor: Actor<'_>,
    file_id: &str,
    mentioned_user_id: &str,
    ip: &str,
) -> AppResult<()> {
    access::require(db, redis, Some(actor.access()), file_id, Role::Admin).await?;

    let file = sqlx::query!(
        r#"SELECT "displayName" AS display_name, "isMentionRestricted" AS mention_restricted
           FROM "file" WHERE id = $1"#,
        file_id
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("File not found"))?;

    let exists = sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM "user" WHERE id = $1) AS "exists!""#,
        mentioned_user_id
    )
    .fetch_one(db)
    .await?;
    if !exists {
        return Err(AppError::not_found("Mentioned user not found"));
    }

    sqlx::query!(
        r#"INSERT INTO file_mention (id, "fileId", "mentionedUserId", "addedById", "createdAt")
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT ("fileId", "mentionedUserId") DO UPDATE SET "addedById" = EXCLUDED."addedById""#,
        new_cuid(),
        file_id,
        mentioned_user_id,
        actor.id,
        Utc::now().naive_utc(),
    )
    .execute(db)
    .await?;

    if mentioned_user_id != actor.id {
        let message = format!("{} mentioned you in \"{}\".", actor.name, file.display_name);
        notify(
            db,
            redis,
            [mentioned_user_id],
            &NotifyInput {
                kind: NotificationKind::Mention,
                message: &message,
                file_id: Some(file_id),
            },
        )
        .await?;
    }
    if file.mention_restricted {
        access::invalidate(redis, Some(mentioned_user_id), Some(file_id)).await?;
    }
    after_change(
        db,
        redis,
        actor,
        file_id,
        mentioned_user_id,
        AuditAction::MentionAdd,
        ip,
    )
    .await
}

/// Remove a mention (`removeMention`). Idempotent; always invalidates the user's cached
/// decision, which revokes mention-based access on restricted files.
pub async fn remove_mention(
    db: &PgPool,
    redis: &RedisHandle,
    actor: Actor<'_>,
    file_id: &str,
    mentioned_user_id: &str,
    ip: &str,
) -> AppResult<()> {
    access::require(db, redis, Some(actor.access()), file_id, Role::Admin).await?;
    sqlx::query!(
        r#"DELETE FROM file_mention WHERE "fileId" = $1 AND "mentionedUserId" = $2"#,
        file_id,
        mentioned_user_id
    )
    .execute(db)
    .await?;
    access::invalidate(redis, Some(mentioned_user_id), Some(file_id)).await?;
    after_change(
        db,
        redis,
        actor,
        file_id,
        mentioned_user_id,
        AuditAction::MentionRemove,
        ip,
    )
    .await
}
