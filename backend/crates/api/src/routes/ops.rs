//! Operations routes (R8.3, R8.4): job status, the superadmin jobs console and recycle bin,
//! and the Prometheus scrape.

use anticloud_core::access::AccessUser;
use anticloud_core::error::ApiErrorBody;
use anticloud_core::metrics::{CONTENT_TYPE, render};
use anticloud_core::model::{JobStatus, JobType};
use anticloud_core::ops::{
    AdminDeletedFile, AdminDeletedPage, AdminJob, JobFilter, JobView, JobsPage, TrashOwner,
    admin_recycle_bin, job_for_viewer, list_jobs, retry_job,
};
use axum::extract::{Path, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use validator::Validate;

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{CronSecret, CurrentUser, RequireRole, Superadmin, ValidQuery};

/// Operations routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/jobs/{id}", get(get_job))
        .route("/api/v1/admin/jobs", get(admin_jobs))
        .route("/api/v1/admin/jobs/{id}/retry", post(retry))
        .route("/api/v1/admin/recycle-bin", get(recycle_bin))
        .route("/api/metrics", get(metrics))
}

/// OpenAPI fragment of this module (assembled by `api::openapi`, W4-C).
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(get_job, admin_jobs, retry, recycle_bin, metrics),
    components(schemas(
        JobView,
        JobsPage,
        AdminJob,
        AdminDeletedPage,
        AdminDeletedFile,
        TrashOwner,
        RetriedJob,
        ApiErrorBody
    ))
)]
#[allow(
    dead_code,
    reason = "merged into the API document by api/src/openapi.rs (W4-C)"
)]
pub(crate) struct ApiDoc;

/// A job's status (`getJob`): its requester, ADMIN or above, or (compression jobs) whoever
/// may write the file.
#[utoipa::path(
    get,
    path = "/api/v1/jobs/{id}",
    params(("id" = String, Path, description = "Job id")),
    responses(
        (status = 200, description = "Job status", body = JobView),
        (status = 401, description = "Not signed in", body = ApiErrorBody),
        (status = 403, description = "Access denied to this job", body = ApiErrorBody),
        (status = 404, description = "Job not found", body = ApiErrorBody),
    ),
    tag = "jobs"
)]
pub async fn get_job(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
) -> ApiResult<Json<JobView>> {
    let caller = AccessUser {
        id: &user.id,
        role: user.role,
    };
    Ok(Json(job_for_viewer(&state.0, caller, &id).await?))
}

/// Filters and paging of the jobs console.
#[derive(Debug, Deserialize, Validate, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct JobsQuery {
    /// Only jobs in this state.
    status: Option<JobStatus>,
    /// Only jobs of this type.
    #[serde(rename = "type")]
    #[param(rename = "type")]
    kind: Option<JobType>,
    /// `nextCursor` of the previous page.
    #[validate(length(max = 512, message = "Invalid cursor"))]
    cursor: Option<String>,
    /// Page size, 1-100 (default 50).
    #[validate(range(min = 1, max = 100, message = "limit must be between 1 and 100"))]
    limit: Option<i64>,
}

/// The jobs console: newest jobs with filters and paging, queue depth and cache hit rate.
/// SUPERADMIN only.
#[utoipa::path(
    get,
    path = "/api/v1/admin/jobs",
    params(JobsQuery),
    responses(
        (status = 200, description = "One page of jobs", body = JobsPage),
        (status = 400, description = "Invalid filter", body = ApiErrorBody),
        (status = 401, description = "Not signed in", body = ApiErrorBody),
        (status = 403, description = "Not a superadmin", body = ApiErrorBody),
    ),
    tag = "admin"
)]
pub async fn admin_jobs(
    State(state): State<AppState>,
    _: RequireRole<Superadmin>,
    ValidQuery(query): ValidQuery<JobsQuery>,
) -> ApiResult<Json<JobsPage>> {
    let filter = JobFilter {
        status: query.status,
        kind: query.kind,
        cursor: query.cursor,
        limit: query.limit,
    };
    Ok(Json(list_jobs(&state.0, &filter).await?))
}

/// Response of a retry.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct RetriedJob {
    /// The re-queued job.
    job_id: String,
}

/// Re-queue a `FAILED` or `DEAD_LETTER` job on its lane (`retryDeadJob`; virus scans go back
/// to `job:scan:queue`). SUPERADMIN only; audited.
#[utoipa::path(
    post,
    path = "/api/v1/admin/jobs/{id}/retry",
    params(("id" = String, Path, description = "Job id")),
    responses(
        (status = 200, description = "Re-queued", body = RetriedJob),
        (status = 400, description = "Job is neither failed nor dead-lettered", body = ApiErrorBody),
        (status = 401, description = "Not signed in", body = ApiErrorBody),
        (status = 403, description = "Not a superadmin", body = ApiErrorBody),
        (status = 404, description = "Job not found", body = ApiErrorBody),
    ),
    tag = "admin"
)]
pub async fn retry(
    State(state): State<AppState>,
    gate: RequireRole<Superadmin>,
    Path(id): Path<String>,
) -> ApiResult<Json<RetriedJob>> {
    let user = gate.into_user();
    retry_job(&state.0, &user.id, &id).await?;
    Ok(Json(RetriedJob { job_id: id }))
}

/// Paging of the recycle bin.
#[derive(Debug, Deserialize, Validate, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct RecycleBinQuery {
    /// `nextCursor` of the previous page.
    #[validate(length(max = 512, message = "Invalid cursor"))]
    cursor: Option<String>,
}

/// Every user's trashed files inside the 30-day window, with owners. SUPERADMIN only.
#[utoipa::path(
    get,
    path = "/api/v1/admin/recycle-bin",
    params(RecycleBinQuery),
    responses(
        (status = 200, description = "One page of trashed files", body = AdminDeletedPage),
        (status = 401, description = "Not signed in", body = ApiErrorBody),
        (status = 403, description = "Not a superadmin", body = ApiErrorBody),
    ),
    tag = "admin"
)]
pub async fn recycle_bin(
    State(state): State<AppState>,
    _: RequireRole<Superadmin>,
    ValidQuery(query): ValidQuery<RecycleBinQuery>,
) -> ApiResult<Json<AdminDeletedPage>> {
    Ok(Json(
        admin_recycle_bin(&state.0.db, query.cursor.as_deref()).await?,
    ))
}

/// Prometheus scrape (`GET /api/metrics`), for `Authorization: Bearer <CRON_SECRET>` only.
#[utoipa::path(
    get,
    path = "/api/metrics",
    security(("cron_secret" = [])),
    responses(
        (status = 200, description = "Prometheus text exposition 0.0.4", body = String, content_type = "text/plain"),
        (status = 401, description = "Missing or wrong bearer", body = String, content_type = "text/plain"),
        (status = 500, description = "A metric source failed", body = String, content_type = "text/plain"),
    ),
    tag = "ops"
)]
pub async fn metrics(State(state): State<AppState>, _: CronSecret) -> Response {
    match render(&state.0).await {
        Ok(text) => (
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, CONTENT_TYPE),
                (
                    header::CACHE_CONTROL,
                    "no-store, no-cache, must-revalidate, proxy-revalidate",
                ),
            ],
            text,
        )
            .into_response(),
        Err(err) => {
            tracing::error!(error = ?err.source_error(), "failed to generate metrics");
            (StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error").into_response()
        }
    }
}
