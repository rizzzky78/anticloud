//! Scan status and the antivirus quarantine (R8.3, R11.2; ports of `actions/scan.ts`,
//! `actions/scan-status.ts` and the quarantine page data).
//!
//! The quarantine and rescans are SUPERADMIN-only, as in TS; the scan status needs a session
//! and read access to the file. Every service call lives in `core::quarantine`.

use anticloud_core::files::FileIdResult;
use anticloud_core::quarantine::{
    self, QuarantinePage, QuarantineUser, QuarantinedFile, RescanFailedResult, ScanStatusChange,
    ScanStatusView,
};
use anticloud_core::scan::ScanPhase;
use axum::extract::{Path, State};
use axum::routing::{delete, get, post};
use axum::{Json, Router};

use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{CurrentUser, FileAccess, Guest, ListQuery, RequireRole, Superadmin, ValidQuery};

/// Scan and quarantine routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/files/{id}/rescan", post(rescan))
        .route("/api/v1/files/{id}/scan-status", get(scan_status))
        .route("/api/v1/admin/quarantine", get(list))
        .route("/api/v1/admin/quarantine/rescan-failed", post(rescan_failed))
        .route("/api/v1/admin/quarantine/{id}", delete(delete_quarantined))
        .route("/api/v1/admin/quarantine/{id}/release", post(release))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[allow(
    dead_code,
    reason = "read by crate::openapi once W4-C's document builder is merged"
)]
#[derive(utoipa::OpenApi)]
#[openapi(
    paths(rescan, scan_status, list, rescan_failed, delete_quarantined, release),
    components(schemas(
        QuarantinePage,
        QuarantineUser,
        QuarantinedFile,
        RescanFailedResult,
        ScanPhase,
        ScanStatusChange,
        ScanStatusView
    ))
)]
pub(crate) struct ApiDoc;

/// Scan a file's current content again (`rescanFile`): a scan is queued and the status goes back
/// to `PENDING`, except that an `INFECTED` file stays blocked until the new verdict.
#[utoipa::path(
    post,
    path = "/api/v1/files/{id}/rescan",
    tag = "scan",
    params(("id" = String, Path, description = "File id")),
    responses(
        (status = 200, body = ScanStatusChange),
        (status = 400, description = "Scanning is not configured"),
        (status = 401), (status = 403, description = "Not a superadmin"),
        (status = 404), (status = 409, description = "The content changed meanwhile")
    )
)]
async fn rescan(
    State(state): State<AppState>,
    caller: RequireRole<Superadmin>,
    Path(id): Path<String>,
) -> ApiResult<Json<ScanStatusChange>> {
    Ok(Json(
        quarantine::rescan_file(&state.0, &caller.into_user().id, &id).await?,
    ))
}

/// Antivirus status of a file's content, polled while a scan is pending (`getScanStatus`).
#[utoipa::path(
    get,
    path = "/api/v1/files/{id}/scan-status",
    tag = "scan",
    params(("id" = String, Path, description = "File id")),
    responses((status = 200, body = ScanStatusView), (status = 401), (status = 403), (status = 404))
)]
async fn scan_status(
    State(state): State<AppState>,
    // First, so a signed-out caller gets 401 and not the 403 of a private file.
    _: CurrentUser,
    access: FileAccess<Guest>,
) -> ApiResult<Json<ScanStatusView>> {
    Ok(Json(quarantine::scan_status(&state.0, &access.file_id).await?))
}

/// Files flagged `INFECTED` or `FAILED`, newest verdict first (the quarantine page). `q`
/// matches the name, the signature and the owner and uploader emails.
#[utoipa::path(
    get,
    path = "/api/v1/admin/quarantine",
    operation_id = "list_quarantine",
    tag = "scan",
    params(ListQuery),
    responses((status = 200, body = QuarantinePage), (status = 401), (status = 403, description = "Not a superadmin"))
)]
async fn list(
    State(state): State<AppState>,
    _: RequireRole<Superadmin>,
    ValidQuery(query): ValidQuery<ListQuery>,
) -> ApiResult<Json<QuarantinePage>> {
    let page = quarantine::list(
        &state.0,
        query.q.as_deref(),
        query.cursor.as_deref(),
        query.limit(),
    );
    Ok(Json(page.await?))
}

/// Release a false positive: `CLEAN`, audited, the uploader notified (`releaseFile`).
#[utoipa::path(
    post,
    path = "/api/v1/admin/quarantine/{id}/release",
    tag = "scan",
    params(("id" = String, Path, description = "File id")),
    responses(
        (status = 200, body = ScanStatusChange),
        (status = 400, description = "The file is not flagged as infected"),
        (status = 401), (status = 403, description = "Not a superadmin"),
        (status = 404), (status = 409, description = "The file changed meanwhile")
    )
)]
async fn release(
    State(state): State<AppState>,
    caller: RequireRole<Superadmin>,
    Path(id): Path<String>,
) -> ApiResult<Json<ScanStatusChange>> {
    Ok(Json(
        quarantine::release_file(&state.0, &caller.into_user().id, &id).await?,
    ))
}

/// Rescan every `FAILED` file and version, e.g. after a clamd outage (`rescanFailed`).
#[utoipa::path(
    post,
    path = "/api/v1/admin/quarantine/rescan-failed",
    tag = "scan",
    responses(
        (status = 200, body = RescanFailedResult),
        (status = 400, description = "Scanning is not configured"),
        (status = 401), (status = 403, description = "Not a superadmin")
    )
)]
async fn rescan_failed(
    State(state): State<AppState>,
    caller: RequireRole<Superadmin>,
) -> ApiResult<Json<RescanFailedResult>> {
    Ok(Json(
        quarantine::rescan_failed(&state.0, &caller.into_user().id).await?,
    ))
}

/// Permanently delete a quarantined file (`deleteQuarantinedFile`).
#[utoipa::path(
    delete,
    path = "/api/v1/admin/quarantine/{id}",
    tag = "scan",
    params(("id" = String, Path, description = "File id")),
    responses(
        (status = 200, body = FileIdResult),
        (status = 400, description = "The file is not quarantined"),
        (status = 401), (status = 403, description = "Not a superadmin"), (status = 404)
    )
)]
async fn delete_quarantined(
    State(state): State<AppState>,
    caller: RequireRole<Superadmin>,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    quarantine::delete_quarantined(&state.0, &caller.into_user().id, &id).await?;
    Ok(Json(FileIdResult::new(&id)))
}
