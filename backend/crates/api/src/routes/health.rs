//! Liveness and readiness probes (R0.5).
//!
//! Public by design: they expose only up/down per component, never error detail (that goes
//! to the log). `/healthz` and `/readyz` are for the container runtime on the private
//! network; `/api/health` is the same liveness answer on the path the gateway forwards.

use std::future::Future;
use std::time::Duration;

use anticloud_core::db;
use anticloud_core::error::AppResult;
use anticloud_core::redis::RedisHandle;
use anticloud_core::storage::Storage;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use serde::Serialize;
use sqlx::PgPool;

use crate::AppState;

/// Deadline of each readiness check.
const CHECK_TIMEOUT: Duration = Duration::from_secs(2);

/// Probe routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/healthz", get(liveness))
        .route("/api/health", get(api_health))
        .route("/readyz", get(readiness))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(liveness, api_health, readiness))]
pub(crate) struct ApiDoc;

/// Liveness body.
#[derive(Debug, Serialize, utoipa::ToSchema)]
struct Liveness {
    status: &'static str,
}

/// State of one dependency.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
enum Component {
    Up,
    Down,
}

/// Readiness body: one entry per dependency.
#[derive(Debug, Serialize, utoipa::ToSchema)]
struct Readiness {
    postgres: Component,
    redis: Component,
    storage: Component,
}

/// `200 {"status":"ok"}` while the process can serve requests.
#[utoipa::path(get, path = "/healthz", tag = "health", security(()),
    responses((status = 200, body = Liveness)))]
async fn liveness() -> Json<Liveness> {
    Json(Liveness { status: "ok" })
}

/// [`liveness`] on the path the gateway forwards (one OpenAPI operation per path).
#[utoipa::path(get, path = "/api/health", tag = "health", security(()),
    responses((status = 200, body = Liveness)))]
async fn api_health() -> Json<Liveness> {
    liveness().await
}

/// `200` when Postgres, Redis and storage all answer within the deadline, `503` otherwise.
#[utoipa::path(get, path = "/readyz", tag = "health", security(()), responses(
    (status = 200, body = Readiness), (status = 503, body = Readiness)))]
async fn readiness(
    State(pool): State<PgPool>,
    State(redis): State<RedisHandle>,
    State(storage): State<Storage>,
) -> (StatusCode, Json<Readiness>) {
    let (postgres, redis, storage) = tokio::join!(
        check("postgres", db::ping(&pool)),
        check("redis", redis.ping()),
        check("storage", storage.health()),
    );
    let body = Readiness {
        postgres,
        redis,
        storage,
    };
    let all_up = [postgres, redis, storage].iter().all(|c| *c == Component::Up);
    let status = if all_up {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (status, Json(body))
}

/// Run one probe under [`CHECK_TIMEOUT`]; failures are logged, not returned.
async fn check(name: &'static str, probe: impl Future<Output = AppResult<()>>) -> Component {
    match tokio::time::timeout(CHECK_TIMEOUT, probe).await {
        Ok(Ok(())) => Component::Up,
        Ok(Err(err)) => {
            tracing::warn!(component = name, error = ?err.source_error(), "readiness check failed");
            Component::Down
        }
        Err(_) => {
            tracing::warn!(component = name, "readiness check timed out");
            Component::Down
        }
    }
}
