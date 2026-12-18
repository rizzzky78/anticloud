//! External trigger of the maintenance pass (R8.4; port of `app/api/cron/expire/route.ts`).
//!
//! The worker already runs the pass on a schedule; this route serves deployments that prefer an
//! external cron. Mounted outside the request deadline, since a pass may purge for minutes.

use anticloud_core::maintenance::{self, MaintenanceReport};
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use serde_json::json;
use utoipa::ToSchema;

use crate::AppState;
use crate::extract::CronSecret;

/// Cron routes.
pub fn router() -> Router<AppState> {
    Router::new().route("/api/cron/expire", get(expire))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[allow(
    dead_code,
    reason = "read by crate::openapi once W4-C's document builder is merged"
)]
#[derive(utoipa::OpenApi)]
#[openapi(paths(expire), components(schemas(ExpireResponse, MaintenanceReport)))]
pub(crate) struct ApiDoc;

/// `{ success: true, ...report }`, as the TS route answers.
#[derive(Debug, Serialize, ToSchema)]
pub struct ExpireResponse {
    /// Always `true` here; a failed pass answers `500 { success: false }`.
    success: bool,
    /// What the pass did; `ran = false` when another caller held the lock.
    #[serde(flatten)]
    report: MaintenanceReport,
}

/// Run one maintenance pass under its lock and return the report. Needs
/// `Authorization: Bearer <CRON_SECRET>`.
#[utoipa::path(
    get,
    path = "/api/cron/expire",
    tag = "cron",
    security(("bearer" = [])),
    responses(
        (status = 200, body = ExpireResponse),
        (status = 401, description = "Missing or wrong bearer"),
        (status = 500, description = "The pass failed: `{ success: false }`")
    )
)]
async fn expire(_: CronSecret, State(state): State<AppState>) -> Response {
    let ctx = state.0.clone();
    // A detached task: a client that hangs up never aborts the pass with the lock still held.
    let pass = tokio::spawn(async move { maintenance::run(&ctx).await }).await;
    match pass {
        Ok(Ok(report)) => Json(ExpireResponse {
            success: true,
            report,
        })
        .into_response(),
        Ok(Err(err)) => {
            tracing::error!(error = ?err.source_error(), message = err.message(), "cron maintenance failed");
            failure()
        }
        Err(err) => {
            tracing::error!(error = %err, "cron maintenance task ended abnormally");
            failure()
        }
    }
}

fn failure() -> Response {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({ "success": false })),
    )
        .into_response()
}
