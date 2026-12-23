//! Operations consoles (R8.3): job status for its requester, the superadmin jobs console with
//! retry, and the superadmin recycle bin. Ports `actions/jobs.ts` and the data loaders of
//! `app/(app)/admin/jobs` and `app/(app)/admin/recycle-bin`.

use ::redis::AsyncCommands;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::PgPool;

use crate::access::{AccessUser, assert_write_access};
use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::files::list::{TRASH_PAGE_SIZE, TRASH_RETENTION_DAYS};
use crate::files::{iso, parse_iso};
use crate::jobs::JobQueue;
use crate::model::{Job, JobStatus, JobType, Role, Timestamp};
use crate::redis::RedisHandle;

/// Default and largest page of the jobs console.
pub const JOBS_PAGE_SIZE: i64 = 50;
/// Largest page a caller may ask for.
pub const JOBS_MAX_PAGE_SIZE: i64 = 100;

/// A job as its requester sees it (`getJob`): no payload, storage keys stripped from the
/// result, worker errors generic for non-admins.
#[derive(Debug, Clone, PartialEq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    /// Job id.
    pub id: String,
    /// Job type.
    #[serde(rename = "type")]
    pub kind: JobType,
    /// Lifecycle state.
    pub status: JobStatus,
    /// Attempts so far.
    pub attempts: i32,
    /// Attempt budget.
    pub max_attempts: i32,
    /// Last error (generic text unless the caller is ADMIN or above).
    pub error: Option<String>,
    /// Result without storage internals.
    #[schema(value_type = Option<Object>)]
    pub result: Option<Value>,
    /// ISO start time.
    pub started_at: Option<String>,
    /// ISO completion time.
    pub completed_at: Option<String>,
    /// ISO creation time.
    pub created_at: String,
}

/// Remove storage internals (object keys) from a job result before it reaches a client
/// (`publicJobResult`).
fn public_job_result(result: Option<Value>) -> Option<Value> {
    match result {
        Some(Value::Object(mut map)) => {
            map.remove("archiveKey");
            Some(Value::Object(map))
        }
        other => other,
    }
}

/// A job's status for its requester, ADMIN+ or (compression jobs) whoever may write the file
/// (`getJob`): `404 Job not found`, `403 Access denied to this job`.
pub async fn job_for_viewer(ctx: &Ctx, user: AccessUser<'_>, job_id: &str) -> AppResult<JobView> {
    let job = Job::find(&ctx.db, job_id)
        .await?
        .ok_or_else(|| AppError::not_found("Job not found"))?;
    let is_admin = user.role.at_least(Role::Admin);
    let is_owner = job.payload.get("userId").and_then(Value::as_str) == Some(user.id);
    if !is_owner && !is_admin {
        let file_id = job.payload.get("fileId").and_then(Value::as_str);
        let allowed = match (job.kind, file_id) {
            (JobType::Compression, Some(file_id)) => {
                assert_write_access(&ctx.db, &ctx.redis, user, file_id, false)
                    .await
                    .is_ok()
            }
            _ => false,
        };
        if !allowed {
            return Err(AppError::forbidden("Access denied to this job"));
        }
    }
    Ok(JobView {
        id: job.id,
        kind: job.kind,
        status: job.status,
        attempts: job.attempts,
        max_attempts: job.max_attempts,
        // Raw worker errors can carry storage or database internals: admins only.
        error: job.error.map(|err| {
            if is_admin {
                err
            } else {
                "The job failed. Please try again.".to_owned()
            }
        }),
        result: public_job_result(job.result),
        started_at: job.started_at.map(iso),
        completed_at: job.completed_at.map(iso),
        created_at: iso(job.created_at),
    })
}

/// A job row as the superadmin console shows it (everything, raw).
#[derive(Debug, Clone, PartialEq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdminJob {
    /// Job id.
    pub id: String,
    /// Job type.
    #[serde(rename = "type")]
    pub kind: JobType,
    /// Lifecycle state.
    pub status: JobStatus,
    /// Payload as enqueued.
    #[schema(value_type = Object)]
    pub payload: Value,
    /// Attempts so far.
    pub attempts: i32,
    /// Attempt budget.
    pub max_attempts: i32,
    /// Result.
    #[schema(value_type = Option<Object>)]
    pub result: Option<Value>,
    /// Last error, raw.
    pub error: Option<String>,
    /// ISO start time.
    pub started_at: Option<String>,
    /// ISO completion time.
    pub completed_at: Option<String>,
    /// ISO creation time.
    pub created_at: String,
    /// ISO last update.
    pub updated_at: String,
}

impl From<Job> for AdminJob {
    fn from(job: Job) -> Self {
        Self {
            id: job.id,
            kind: job.kind,
            status: job.status,
            payload: job.payload,
            attempts: job.attempts,
            max_attempts: job.max_attempts,
            result: job.result,
            error: job.error,
            started_at: job.started_at.map(iso),
            completed_at: job.completed_at.map(iso),
            created_at: iso(job.created_at),
            updated_at: iso(job.updated_at),
        }
    }
}

/// Filters and paging of the jobs console.
#[derive(Debug, Clone, Default)]
pub struct JobFilter {
    /// Only this state.
    pub status: Option<JobStatus>,
    /// Only this type.
    pub kind: Option<JobType>,
    /// Continue after this cursor (from a previous page's `nextCursor`).
    pub cursor: Option<String>,
    /// Page size, 1..=100 (default 50).
    pub limit: Option<i64>,
}

/// One page of the jobs console plus the telemetry tiles of the page.
#[derive(Debug, Clone, PartialEq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct JobsPage {
    /// Jobs, newest first.
    pub jobs: Vec<AdminJob>,
    /// Pass as `cursor` for older jobs.
    pub next_cursor: Option<String>,
    /// Ids waiting in the ready queues of every lane (0 when Redis is unreachable).
    pub queue_depth: u64,
    /// Cache hit rate in percent (0 without lookups).
    pub cache_hit_rate: f64,
}

/// Keyset position: creation time and id of the last row shown.
#[derive(Serialize, Deserialize)]
struct TimeCursor {
    d: String,
    id: String,
}

pub(crate) fn encode_cursor(at: Timestamp, id: &str) -> String {
    let json = serde_json::to_vec(&TimeCursor {
        d: iso(at),
        id: id.to_owned(),
    })
    .unwrap_or_default();
    URL_SAFE_NO_PAD.encode(json)
}

/// `None` for a missing or malformed cursor (the first page is served).
pub(crate) fn decode_cursor(raw: Option<&str>) -> Option<(Timestamp, String)> {
    let raw = raw.filter(|r| !r.is_empty() && r.len() <= 512)?;
    let bytes = URL_SAFE_NO_PAD.decode(raw).ok()?;
    let cursor: TimeCursor = serde_json::from_slice(&bytes).ok()?;
    Some((parse_iso(&cursor.d)?, cursor.id))
}

/// Cut rows fetched with `LIMIT limit + 1` down to the page; `true` when a next page exists.
pub(crate) fn trim_page<T>(rows: &mut Vec<T>, limit: i64) -> bool {
    let limit = usize::try_from(limit).unwrap_or(0);
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    has_more
}

/// Integer value of a Redis counter (`parseInt(raw || "0")`).
pub(crate) async fn counter(redis: &RedisHandle, key: &str) -> AppResult<i64> {
    let raw: Option<String> = redis.conn().get(key).await.map_err(AppError::internal)?;
    Ok(raw.and_then(|v| v.trim().parse().ok()).unwrap_or(0))
}

/// The jobs console (`AdminJobsPage` data): newest first with optional status/type filters
/// and keyset paging, plus queue depth and cache hit rate.
pub async fn list_jobs(ctx: &Ctx, filter: &JobFilter) -> AppResult<JobsPage> {
    let limit = filter
        .limit
        .unwrap_or(JOBS_PAGE_SIZE)
        .clamp(1, JOBS_MAX_PAGE_SIZE);
    let (cursor_at, cursor_id) = decode_cursor(filter.cursor.as_deref()).unzip();
    let mut rows = sqlx::query_as!(
        Job,
        r#"SELECT id, type AS "kind: JobType", status AS "status: JobStatus", payload, attempts,
            "maxAttempts" AS max_attempts, result, error, "startedAt" AS started_at,
            "completedAt" AS completed_at, "createdAt" AS created_at, "updatedAt" AS updated_at
        FROM job
        WHERE ($1::"JobStatus" IS NULL OR status = $1)
            AND ($2::"JobType" IS NULL OR type = $2)
            AND ($3::timestamp IS NULL OR "createdAt" < $3 OR ("createdAt" = $3 AND id < $4))
        ORDER BY "createdAt" DESC, id DESC
        LIMIT $5"#,
        filter.status as Option<JobStatus>,
        filter.kind as Option<JobType>,
        cursor_at,
        cursor_id,
        limit + 1,
    )
    .fetch_all(&ctx.db)
    .await?;
    let has_more = trim_page(&mut rows, limit);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|last| encode_cursor(last.created_at, &last.id));

    let queue_depth = JobQueue::new(ctx.db.clone(), ctx.redis.clone())
        .queue_depth()
        .await
        .unwrap_or(0);
    let hits = counter(&ctx.redis, "metrics:cache_hits_total").await?;
    let misses = counter(&ctx.redis, "metrics:cache_misses_total").await?;
    let lookups = hits + misses;
    #[allow(
        clippy::cast_precision_loss,
        reason = "a percentage; counters stay far below 2^52"
    )]
    let cache_hit_rate = if lookups > 0 {
        hits as f64 / lookups as f64 * 100.0
    } else {
        0.0
    };

    Ok(JobsPage {
        jobs: rows.into_iter().map(AdminJob::from).collect(),
        next_cursor,
        queue_depth,
        cache_hit_rate,
    })
}

/// Re-queue a `FAILED` or `DEAD_LETTER` job on its lane (`retryDeadJob`): `404 Job not
/// found`, `400` for any other state. Audited as `job.retry`.
pub async fn retry_job(ctx: &Ctx, actor_id: &str, job_id: &str) -> AppResult<()> {
    let job = Job::find(&ctx.db, job_id)
        .await?
        .ok_or_else(|| AppError::not_found("Job not found"))?;
    if !matches!(job.status, JobStatus::DeadLetter | JobStatus::Failed) {
        return Err(AppError::bad_request(
            "Only failed or dead-lettered jobs can be retried",
        ));
    }
    JobQueue::new(ctx.db.clone(), ctx.redis.clone())
        .retry(job_id)
        .await?;
    let entry = AuditEntry::new(AuditAction::JobRetry)
        .actor(actor_id)
        .target(AuditTarget::Job, job_id);
    record(&ctx.db, entry).await;
    Ok(())
}

/// The owner shown next to a trashed file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct TrashOwner {
    /// Display name.
    pub name: String,
    /// Email (superadmin view).
    pub email: String,
}

/// One entry of the superadmin recycle bin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdminDeletedFile {
    /// File id.
    pub id: String,
    /// Display name.
    pub display_name: String,
    /// Stored MIME type.
    pub mime_type: String,
    /// Size in bytes, as a decimal string.
    pub size: String,
    /// Folder path.
    pub folder_path: String,
    /// When it was trashed (ISO).
    pub deleted_at: String,
    /// Owner; `None` for unowned files.
    pub owner: Option<TrashOwner>,
}

/// One page of the superadmin recycle bin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct AdminDeletedPage {
    /// Entries, most recently deleted first.
    pub files: Vec<AdminDeletedFile>,
    /// Pass as `cursor` for older entries.
    pub next_cursor: Option<String>,
}

/// Every user's trashed files still inside the 30-day retention window, most recently deleted
/// first, with their owner (`AdminRecycleBinPage` data; the admin scope of
/// `listDeletedFilesForUser`, keyset-paged by 100 like the user's trash).
pub async fn admin_recycle_bin(db: &PgPool, cursor: Option<&str>) -> AppResult<AdminDeletedPage> {
    let cutoff = Utc::now().naive_utc() - chrono::Duration::days(TRASH_RETENTION_DAYS);
    let (cursor_at, cursor_id) = decode_cursor(cursor).unzip();
    let mut rows = sqlx::query!(
        r#"SELECT f.id, f."displayName" AS display_name, f."mimeType" AS mime_type, f.size,
            f."folderPath" AS folder_path, f."deletedAt" AS "deleted_at!",
            u.name AS "owner_name?", u.email AS "owner_email?"
        FROM file f LEFT JOIN "user" u ON u.id = f."ownerId"
        WHERE f."deletedAt" > $1
            AND ($2::timestamp IS NULL OR f."deletedAt" < $2 OR (f."deletedAt" = $2 AND f.id < $3))
        ORDER BY f."deletedAt" DESC, f.id DESC
        LIMIT $4"#,
        cutoff,
        cursor_at,
        cursor_id,
        TRASH_PAGE_SIZE + 1,
    )
    .fetch_all(db)
    .await?;
    let has_more = trim_page(&mut rows, TRASH_PAGE_SIZE);
    let next_cursor = rows
        .last()
        .filter(|_| has_more)
        .map(|last| encode_cursor(last.deleted_at, &last.id));
    let files = rows
        .into_iter()
        .map(|r| AdminDeletedFile {
            owner: r
                .owner_name
                .zip(r.owner_email)
                .map(|(name, email)| TrashOwner { name, email }),
            id: r.id,
            display_name: r.display_name,
            mime_type: r.mime_type,
            size: r.size.to_string(),
            folder_path: r.folder_path,
            deleted_at: iso(r.deleted_at),
        })
        .collect();
    Ok(AdminDeletedPage { files, next_cursor })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn job_results_lose_their_archive_key() {
        assert_eq!(
            public_job_result(Some(json!({ "archiveKey": "archives/x", "files": 3 }))),
            Some(json!({ "files": 3 }))
        );
        assert_eq!(public_job_result(Some(json!([1, 2]))), Some(json!([1, 2])));
        assert_eq!(public_job_result(None), None);
    }

    #[test]
    fn cursors_round_trip_and_reject_junk() {
        let at = parse_iso("2026-03-07T10:00:00.123Z").unwrap();
        let cursor = encode_cursor(at, "job1");
        assert_eq!(decode_cursor(Some(&cursor)), Some((at, "job1".to_owned())));
        assert_eq!(decode_cursor(Some("not-base64!")), None);
        assert_eq!(decode_cursor(Some("")), None);
        assert_eq!(decode_cursor(None), None);
    }
}
