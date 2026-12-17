//! Operational tables: `notification`, `job`, `audit_log`.

use sqlx::PgExecutor;

use super::{JobStatus, JobType, Timestamp};
use crate::error::AppResult;

/// One `notification` row: an in-app notification for one user.
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Notification {
    /// cuid primary key.
    pub id: String,
    /// Recipient.
    pub user_id: String,
    /// Related file, if any.
    pub file_id: Option<String>,
    /// Notification kind (free text, set by the emitter).
    #[sqlx(rename = "type")]
    pub kind: String,
    /// Rendered message.
    pub message: String,
    /// When the recipient read it.
    pub read_at: Option<Timestamp>,
    /// Creation time.
    pub created_at: Timestamp,
}

impl Notification {
    /// Load a notification by id. Doubles as the compile-time schema guard for `notification`
    /// (R1.3): it names every column, so a renamed, retyped or dropped column fails
    /// `cargo sqlx prepare`.
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "userId" AS user_id, "fileId" AS file_id, type AS kind, message,
                "readAt" AS read_at, "createdAt" AS created_at
            FROM notification WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `job` row: the durable record of a queued background job (Redis is the live queue).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct Job {
    /// cuid primary key.
    pub id: String,
    /// Job kind.
    #[sqlx(rename = "type")]
    pub kind: JobType,
    /// Lifecycle state.
    pub status: JobStatus,
    /// Kind-specific payload JSON.
    pub payload: serde_json::Value,
    /// Attempts so far.
    pub attempts: i32,
    /// Attempts before dead-lettering.
    pub max_attempts: i32,
    /// Kind-specific result JSON.
    pub result: Option<serde_json::Value>,
    /// Last error message.
    pub error: Option<String>,
    /// When the current or last attempt started.
    pub started_at: Option<Timestamp>,
    /// When the job completed.
    pub completed_at: Option<Timestamp>,
    /// Creation time.
    pub created_at: Timestamp,
    /// Last update time (staleness sweeps filter on it).
    pub updated_at: Timestamp,
}

impl Job {
    /// Load a job by id; also the schema guard for `job` (see [`Notification::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, type AS "kind: JobType", status AS "status: JobStatus", payload, attempts,
                "maxAttempts" AS max_attempts, result, error, "startedAt" AS started_at,
                "completedAt" AS completed_at, "createdAt" AS created_at, "updatedAt" AS updated_at
            FROM job WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}

/// One `audit_log` row (append-only).
#[derive(Debug, Clone, sqlx::FromRow)]
#[sqlx(rename_all = "camelCase")]
pub struct AuditLog {
    /// cuid primary key.
    pub id: String,
    /// Acting user (`None` = system or deleted user).
    pub actor_id: Option<String>,
    /// Dotted action name (`file.upload`, ...).
    pub action: String,
    /// Kind of the target (`file`, `user`, ...).
    pub target_type: Option<String>,
    /// Target id.
    pub target_id: Option<String>,
    /// Client IP.
    pub ip: Option<String>,
    /// Action-specific JSON.
    pub metadata: Option<serde_json::Value>,
    /// Event time.
    pub created_at: Timestamp,
}

impl AuditLog {
    /// Load an audit entry by id; also the schema guard for `audit_log` (see
    /// [`Notification::find`]).
    pub async fn find(db: impl PgExecutor<'_>, id: &str) -> AppResult<Option<Self>> {
        Ok(sqlx::query_as!(
            Self,
            r#"SELECT id, "actorId" AS actor_id, action, "targetType" AS target_type,
                "targetId" AS target_id, ip, metadata, "createdAt" AS created_at
            FROM audit_log WHERE id = $1"#,
            id
        )
        .fetch_optional(db)
        .await?)
    }
}
