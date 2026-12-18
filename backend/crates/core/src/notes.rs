//! File notes and history (R6.5; port of `actions/notes.ts`).
//!
//! Every save inserts a new `file_note` row with `version = max + 1`. The version is computed
//! inside the `INSERT`, and `(fileId, version)` is unique, so of two concurrent saves from the
//! same base exactly one wins and the other fails with `409 CONFLICT` (TS let the unique
//! violation surface as a 500). The current note is cached as JSON under `note:<fileId>` in the
//! TS format, so either stack reads the other's entries.

use ::redis::AsyncCommands;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;
use utoipa::ToSchema;

use crate::access::{self, AccessUser};
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::ids::new_cuid;
use crate::mentions::Actor;
use crate::notify::{NotificationKind, notify_file_owner};
use crate::redis::RedisHandle;
use crate::search::{invalidate_user_search_cache, iso, update_search_vector};

/// Cached current-note lifetime.
const NOTE_TTL_SECONDS: u64 = 10 * 60;
/// Longest note body, in UTF-16 units like zod's `max(100_000)`.
pub const NOTE_MAX_LEN: usize = 100_000;

/// One note version (`NoteSnapshot`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct NoteSnapshot {
    /// Row id.
    pub id: String,
    /// Version number, from 1.
    pub version: i32,
    /// Markdown body (may be empty: a cleared note).
    pub body: String,
    /// Author, `null` once the user is deleted.
    pub author_id: Option<String>,
    /// Author display name.
    pub author_name: Option<String>,
    /// When the version was saved (ISO-8601).
    pub created_at: String,
}

fn note_key(file_id: &str) -> String {
    format!("note:{file_id}")
}

/// Validate a note body: at most 100 000 UTF-16 units (empty clears the note).
pub fn validate_body(body: &str) -> AppResult<()> {
    if body.encode_utf16().count() > NOTE_MAX_LEN {
        return Err(AppError::bad_request("Note is too long"));
    }
    Ok(())
}

/// The current note of a file, `None` before the first save (`getCurrentNote`). Needs any
/// access level on the file.
pub async fn current_note(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
) -> AppResult<Option<NoteSnapshot>> {
    if access::access_for(db, redis, Some(user), file_id)
        .await?
        .is_none()
    {
        return Err(AppError::forbidden("You do not have access to this resource"));
    }
    let cached: Option<String> = redis
        .conn()
        .get(note_key(file_id))
        .await
        .map_err(AppError::internal)?;
    if let Some(snapshot) = cached.and_then(|raw| serde_json::from_str(&raw).ok()) {
        return Ok(Some(snapshot));
    }

    let Some(snapshot) = history(db, file_id, 1).await?.into_iter().next() else {
        return Ok(None);
    };
    cache_note(redis, file_id, &snapshot).await?;
    Ok(Some(snapshot))
}

async fn cache_note(redis: &RedisHandle, file_id: &str, note: &NoteSnapshot) -> AppResult<()> {
    let raw = serde_json::to_string(note)?;
    redis
        .conn()
        .set_ex::<_, _, ()>(note_key(file_id), raw, NOTE_TTL_SECONDS)
        .await
        .map_err(AppError::internal)
}

/// The `409` of a save that lost against another one.
fn stale_note() -> AppError {
    AppError::conflict("The note was changed by someone else. Reload it and try again.")
}

/// Save a new note version (`saveNote`): collaborators only, not on read-only files. `body`
/// must pass [`validate_body`].
///
/// `base_version` is the version the editor started from (0 for a new note). When given, the
/// save is refused with `409` unless it is still the latest, so a stale editor cannot silently
/// overwrite a newer note. `None` keeps the TS behaviour (always append).
pub async fn save_note(
    db: &PgPool,
    redis: &RedisHandle,
    actor: Actor<'_>,
    file_id: &str,
    body: &str,
    base_version: Option<i32>,
    ip: &str,
) -> AppResult<NoteSnapshot> {
    let user = AccessUser {
        id: actor.id,
        role: actor.role,
    };
    access::require_contributor(db, redis, user, file_id).await?;
    let read_only = sqlx::query_scalar!(r#"SELECT "isReadOnly" FROM "file" WHERE id = $1"#, file_id)
        .fetch_optional(db)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    if read_only {
        return Err(AppError::new(
            AppErrorCode::ReadOnly,
            "Cannot edit notes on a read-only file",
        ));
    }

    let row = sqlx::query!(
        r#"WITH ins AS (
             INSERT INTO file_note (id, "fileId", version, body, "authorId", "createdAt")
             SELECT $1, $2, coalesce(max(version), 0) + 1, $3, $4, $5
             FROM file_note WHERE "fileId" = $2
             HAVING $6::int4 IS NULL OR coalesce(max(version), 0) = $6
             RETURNING id, version, body, "authorId", "createdAt"
           )
           SELECT ins.id AS "id!", ins.version AS "version!", ins.body AS "body!",
                  ins."authorId" AS author_id, ins."createdAt" AS "created_at!", u.name AS "author_name?"
           FROM ins LEFT JOIN "user" u ON u.id = ins."authorId""#,
        new_cuid(),
        file_id,
        body,
        actor.id,
        Utc::now().naive_utc(),
        base_version,
    )
    .fetch_optional(db)
    .await
    .map_err(|err| match AppError::from(err) {
        conflict if conflict.code() == AppErrorCode::Conflict => stale_note(),
        other => other,
    })?
    .ok_or_else(stale_note)?;
    let snapshot = NoteSnapshot {
        id: row.id,
        version: row.version,
        body: row.body,
        author_id: row.author_id,
        author_name: row.author_name,
        created_at: iso(row.created_at),
    };

    // Replace the cached note before returning so no reader sees the old version.
    let _: () = redis
        .conn()
        .del(note_key(file_id))
        .await
        .map_err(AppError::internal)?;
    cache_note(redis, file_id, &snapshot).await?;

    update_search_vector(db, file_id).await?;
    invalidate_user_search_cache(redis).await?;
    let author = actor.name.to_owned();
    if let Err(err) = notify_file_owner(db, redis, file_id, actor.id, NotificationKind::Note, |name| {
        format!("{author} edited the note on \"{name}\".")
    })
    .await
    {
        tracing::warn!(error = ?err.source_error(), "note notification failed");
    }
    audit::record(
        db,
        AuditEntry::new(AuditAction::NoteSave)
            .actor(actor.id)
            .target(AuditTarget::File, file_id)
            .ip(ip)
            .metadata(json!({ "version": snapshot.version })),
    )
    .await;
    Ok(snapshot)
}

/// The newest `limit` versions, newest first (`getNoteHistory`). The caller checks the
/// `ADMIN` level on the file.
pub async fn history(db: &PgPool, file_id: &str, limit: u8) -> AppResult<Vec<NoteSnapshot>> {
    let rows = sqlx::query!(
        r#"SELECT n.id, n.version, n.body, n."authorId" AS author_id, n."createdAt" AS created_at,
                  u.name AS "author_name?"
           FROM file_note n LEFT JOIN "user" u ON u.id = n."authorId"
           WHERE n."fileId" = $1
           ORDER BY n.version DESC
           LIMIT $2"#,
        file_id,
        i64::from(limit),
    )
    .fetch_all(db)
    .await?;
    Ok(rows
        .into_iter()
        .map(|row| NoteSnapshot {
            id: row.id,
            version: row.version,
            body: row.body,
            author_id: row.author_id,
            author_name: row.author_name,
            created_at: iso(row.created_at),
        })
        .collect())
}
