//! Notification persistence and pub/sub publish (R6.2; port of `lib/notify.ts`).
//!
//! Every notification is persisted, then announced on the recipient's Redis channel
//! `notify:<userId>` so open SSE streams (this process's [`crate::realtime`] hub, or a Next.js
//! process during the build-out) update at once. The row is the source of truth: publishing is
//! best-effort and clients re-sync the unread count on reconnect.
//!
//! Wire compatibility with TS: the channel name and the JSON payload
//! (`{"type":…,"message":…,"fileId":…}`, keys in that order, full message, `fileId` `null` when
//! absent) are byte-identical to `JSON.stringify` in `notify()`, so either stack's publisher
//! reaches either stack's subscribers.

use std::collections::HashSet;

use chrono::Utc;
use serde::Serialize;
use sqlx::PgPool;

use crate::error::AppResult;
use crate::ids::new_cuid;
use crate::redis::RedisHandle;

/// Prefix of the per-user channel (`NOTIFY_CHANNEL_PREFIX` in `lib/notify.ts`).
pub const NOTIFY_CHANNEL_PREFIX: &str = "notify:";

/// Recipients per call; the rest are dropped, as in TS.
const MAX_RECIPIENTS: usize = 1000;

/// Stored message length, in UTF-16 code units like `message.slice(0, 500)`.
const MESSAGE_MAX_UTF16: usize = 500;

/// Notification kind (`NotificationType` in `lib/notify.ts`), stored as text in
/// `notification.type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum NotificationKind {
    /// Someone mentioned the recipient on a file.
    Mention,
    /// A file or folder was shared with the recipient.
    Share,
    /// Group membership changed.
    Group,
    /// A collaborator changed the recipient's file.
    FileUpdate,
    /// A note was saved on the recipient's file.
    Note,
    /// A background job finished or failed.
    Job,
    /// Security event (antivirus verdict, ...).
    Security,
}

impl NotificationKind {
    /// The stored and published value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Mention => "MENTION",
            Self::Share => "SHARE",
            Self::Group => "GROUP",
            Self::FileUpdate => "FILE_UPDATE",
            Self::Note => "NOTE",
            Self::Job => "JOB",
            Self::Security => "SECURITY",
        }
    }
}

/// One notification to send (`NotifyInput`).
#[derive(Debug, Clone, Copy)]
pub struct NotifyInput<'a> {
    /// Kind.
    pub kind: NotificationKind,
    /// Rendered message (stored truncated to 500 UTF-16 units, published in full).
    pub message: &'a str,
    /// Related file, if any.
    pub file_id: Option<&'a str>,
}

/// The pub/sub payload, field order as `JSON.stringify({ type, message, fileId })`.
#[derive(Serialize)]
struct Payload<'a> {
    #[serde(rename = "type")]
    kind: NotificationKind,
    message: &'a str,
    #[serde(rename = "fileId")]
    file_id: Option<&'a str>,
}

/// The Redis channel of one user.
#[must_use]
pub fn channel(user_id: &str) -> String {
    format!("{NOTIFY_CHANNEL_PREFIX}{user_id}")
}

/// The JSON payload published for `input`, byte-identical to the TS one.
pub fn encode_payload(input: &NotifyInput<'_>) -> AppResult<String> {
    Ok(serde_json::to_string(&Payload {
        kind: input.kind,
        message: input.message,
        file_id: input.file_id,
    })?)
}

/// The longest prefix of `s` that fits in `max` UTF-16 code units.
///
/// JS `slice` counts UTF-16 units and can split a surrogate pair; this never splits a
/// character, so at that exact boundary the stored message is one unit shorter than TS's
/// (which would hold a lone surrogate).
fn truncate_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (index, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..index];
        }
    }
    s
}

/// Recipients deduplicated in first-seen order and capped (`new Set(ids)` + `slice`).
fn recipients<I, S>(user_ids: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut seen = HashSet::new();
    user_ids
        .into_iter()
        .filter(|id| seen.insert(id.as_ref().to_owned()))
        .take(MAX_RECIPIENTS)
        .map(|id| id.as_ref().to_owned())
        .collect()
}

/// Persist and push one notification to each recipient (deduplicated, at most 1 000).
///
/// The rows go in with one statement (like `createMany`), so an unknown recipient fails the
/// whole call. Publishing happens after the insert and never fails the call.
#[tracing::instrument(skip_all, fields(kind = input.kind.as_str()))]
pub async fn notify<I, S>(
    db: &PgPool,
    redis: &RedisHandle,
    user_ids: I,
    input: &NotifyInput<'_>,
) -> AppResult<()>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let recipients = recipients(user_ids);
    if recipients.is_empty() {
        return Ok(());
    }

    let ids: Vec<String> = recipients.iter().map(|_| new_cuid()).collect();
    sqlx::query!(
        r#"INSERT INTO notification (id, "userId", "fileId", type, message, "createdAt")
           SELECT t.id, t.user_id, $3, $4, $5, $6
           FROM UNNEST($1::text[], $2::text[]) AS t(id, user_id)"#,
        &ids,
        &recipients,
        input.file_id,
        input.kind.as_str(),
        truncate_utf16(input.message, MESSAGE_MAX_UTF16),
        Utc::now().naive_utc(),
    )
    .execute(db)
    .await?;

    let payload = encode_payload(input)?;
    let mut pipe = ::redis::pipe();
    for user_id in &recipients {
        pipe.cmd("PUBLISH").arg(channel(user_id)).arg(&payload).ignore();
    }
    if let Err(err) = pipe.query_async::<()>(&mut redis.conn()).await {
        tracing::warn!(error = %err, "notification publish failed; clients re-sync on reconnect");
    }
    Ok(())
}

/// Tell a file's owner about something a collaborator did, unless the actor is the owner.
/// No-op for unknown or unowned files. `describe` turns the file's display name into the
/// message.
pub async fn notify_file_owner(
    db: &PgPool,
    redis: &RedisHandle,
    file_id: &str,
    actor_id: &str,
    kind: NotificationKind,
    describe: impl FnOnce(&str) -> String,
) -> AppResult<()> {
    let file = sqlx::query!(
        r#"SELECT "ownerId" AS owner_id, "displayName" AS display_name FROM "file" WHERE id = $1"#,
        file_id,
    )
    .fetch_optional(db)
    .await?;
    let Some(file) = file else { return Ok(()) };
    let Some(owner_id) = file.owner_id.filter(|owner| owner != actor_id) else {
        return Ok(());
    };
    let message = describe(&file.display_name);
    notify(
        db,
        redis,
        [owner_id],
        &NotifyInput {
            kind,
            message: &message,
            file_id: Some(file_id),
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_matches_json_stringify() {
        let input = NotifyInput {
            kind: NotificationKind::FileUpdate,
            message: "\"a\\b\"\n\u{1}é 😀 \u{2028}",
            file_id: None,
        };
        // Output of JSON.stringify({type, message, fileId: null}) for the same input.
        assert_eq!(
            encode_payload(&input).unwrap(),
            concat!(
                r#"{"type":"FILE_UPDATE","message":"\"a\\b\"\n\u0001é 😀 "#,
                "\u{2028}",
                r#"","fileId":null}"#
            )
        );
        let with_file = NotifyInput {
            file_id: Some("f1"),
            ..input
        };
        assert!(
            encode_payload(&with_file)
                .unwrap()
                .ends_with(r#","fileId":"f1"}"#)
        );
    }

    #[test]
    fn truncates_by_utf16_units_without_splitting_chars() {
        assert_eq!(truncate_utf16("abc", 2), "ab");
        assert_eq!(truncate_utf16("abc", 3), "abc");
        // "😀" is two UTF-16 units.
        assert_eq!(truncate_utf16("a😀b", 3), "a😀");
        assert_eq!(truncate_utf16("a😀b", 2), "a");
        assert_eq!(truncate_utf16(&"é".repeat(600), 500).chars().count(), 500);
    }

    #[test]
    fn recipients_are_deduplicated_in_order_and_capped() {
        assert_eq!(recipients(["b", "a", "b", "c", "a"]), ["b", "a", "c"]);
        let many: Vec<String> = (0..1500).map(|i| format!("u{i}")).collect();
        let capped = recipients(&many);
        assert_eq!(capped.len(), 1000);
        assert_eq!(capped[999], "u999");
    }
}
