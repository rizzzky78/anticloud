//! Audit log console (R6.7; port of `actions/audit.ts#getAuditLogs`). Superadmins only.

use anticloud_core::audit::{self, AuditPage, AuditQuery};
use anticloud_core::error::AppError;
use anticloud_core::model::{Role, Timestamp};
use anticloud_core::redis::RedisHandle;
use anticloud_core::search::{parse_js_date, parse_range_end};
use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::PgPool;
use utoipa::IntoParams;
use validator::Validate;

use crate::AppState;
use crate::error::{ApiError, ApiResult};
use crate::extract::{CurrentUser, ValidQuery};

/// Audit routes.
pub fn router() -> Router<AppState> {
    Router::new().route("/api/v1/admin/audit", get(audit_logs))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(audit_logs))]
pub(crate) struct ApiDoc;

fn default_page() -> u32 {
    1
}

fn default_limit() -> u32 {
    25
}

/// `GET /api/v1/admin/audit` query (`auditQuerySchema`).
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct AuditLogQuery {
    /// Substring of the actor's name, email or username (case-insensitive).
    #[validate(length(max = 256, message = "actorQuery is too long"))]
    actor_query: Option<String>,
    /// Exact target id.
    #[validate(length(max = 512, message = "targetId is too long"))]
    target_id: Option<String>,
    /// Exact action (`all` for every action).
    #[validate(length(max = 128, message = "action is too long"))]
    action: Option<String>,
    /// From (ISO-8601 or `YYYY-MM-DD`).
    #[validate(length(max = 64, message = "Input is too long"))]
    start_date: Option<String>,
    /// Until (ISO-8601, or `YYYY-MM-DD` for that whole day).
    #[validate(length(max = 64, message = "Input is too long"))]
    end_date: Option<String>,
    /// 1-based page (1–10 000, default 1).
    #[serde(default = "default_page")]
    #[validate(range(min = 1, max = 10_000, message = "page must be between 1 and 10000"))]
    page: u32,
    /// Rows per page (1–100, default 25).
    #[serde(default = "default_limit")]
    #[validate(range(min = 1, max = 100, message = "limit must be between 1 and 100"))]
    limit: u32,
}

/// An optional date parameter; empty means unset, anything unparsable is `400`.
fn date_param(
    raw: Option<&str>,
    name: &str,
    parse: fn(&str) -> Option<Timestamp>,
) -> Result<Option<Timestamp>, ApiError> {
    match raw.filter(|v| !v.is_empty()) {
        None => Ok(None),
        Some(v) => parse(v)
            .map(Some)
            .ok_or_else(|| ApiError(AppError::bad_request(format!("Invalid {name}")))),
    }
}

/// One page of the audit log, newest first, with the total and every action name.
#[utoipa::path(
    get,
    path = "/api/v1/admin/audit",
    tag = "audit",
    params(AuditLogQuery),
    responses((status = 200, body = AuditPage), (status = 400), (status = 401), (status = 403, description = "Not a superadmin"))
)]
pub async fn audit_logs(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    State(redis): State<RedisHandle>,
    ValidQuery(query): ValidQuery<AuditLogQuery>,
) -> ApiResult<Json<AuditPage>> {
    if user.role != Role::Superadmin {
        return Err(ApiError(AppError::forbidden("Superadmin access required")));
    }
    let filters = AuditQuery {
        start: date_param(query.start_date.as_deref(), "startDate", parse_js_date)?,
        end: date_param(query.end_date.as_deref(), "endDate", parse_range_end)?,
        actor_query: query.actor_query.filter(|v| !v.is_empty()),
        target_id: query.target_id.filter(|v| !v.is_empty()),
        action: query.action.filter(|v| !v.is_empty()),
        page: query.page,
        limit: query.limit,
    };
    Ok(Json(audit::list_audit_logs(&db, &redis, &filters).await?))
}
