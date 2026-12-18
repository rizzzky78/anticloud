//! Anticloud HTTP API.
//!
//! A thin adapter over `anticloud-core`: extract, call one service, map the result
//! (`RUST_MIGRATION.md` §7.4). [`app`] is public so tests can drive the router with
//! `tower::ServiceExt::oneshot` without a socket.

pub mod error;
pub mod extract;
pub mod middleware;
pub mod openapi;
pub mod routes;

use std::sync::Arc;
use std::time::Duration;

use anticloud_core::config::Config;
use anticloud_core::ctx::Ctx;
use anticloud_core::error::AppError;
use anticloud_core::realtime::RealtimeHub;
use anticloud_core::redis::RedisHandle;
use anticloud_core::storage::Storage;
use axum::extract::FromRef;
use axum::http::{HeaderName, Request, Response, StatusCode, header};
use axum::response::IntoResponse;
use axum::{Extension, Router};
use sqlx::PgPool;
use tower_http::catch_panic::CatchPanicLayer;
use tower_http::request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer};
use tower_http::sensitive_headers::SetSensitiveRequestHeadersLayer;
use tower_http::timeout::TimeoutLayer;
use tower_http::trace::{DefaultOnResponse, TraceLayer};
use tracing::Level;

use crate::error::ApiError;

/// Default request deadline; `routes::streaming_router()` is mounted outside it.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Router state: the core [`Ctx`] behind a newtype, because the orphan rule forbids
/// implementing axum's `FromRef` for core types directly. Handlers extract only what they use
/// (`State<PgPool>`, `State<RedisHandle>`, …).
#[derive(Clone, Debug)]
pub struct AppState(pub Ctx);

impl FromRef<AppState> for Arc<Config> {
    fn from_ref(state: &AppState) -> Self {
        state.0.config.clone()
    }
}

impl FromRef<AppState> for PgPool {
    fn from_ref(state: &AppState) -> Self {
        state.0.db.clone()
    }
}

impl FromRef<AppState> for RedisHandle {
    fn from_ref(state: &AppState) -> Self {
        state.0.redis.clone()
    }
}

impl FromRef<AppState> for Storage {
    fn from_ref(state: &AppState) -> Self {
        state.0.storage.clone()
    }
}

/// Build the full router with its middleware stack.
///
/// Outermost first: mark `cookie`/`authorization` sensitive, assign `x-request-id` (kept if
/// the caller sent one), trace (request id, method, path, status, latency; never headers),
/// echo the request id, turn panics into `INTERNAL`, the edge layers of
/// [`middleware::edge`], and the request deadline.
///
/// Starts its own [`RealtimeHub`]; the binary uses [`app_with_hub`] to keep a handle for
/// graceful shutdown.
pub fn app(ctx: Ctx) -> Router {
    let hub = RealtimeHub::start(&ctx.redis);
    app_with_hub(ctx, hub)
}

/// [`app`] with the process's notification hub (R6.2), reachable by handlers as
/// `Extension<RealtimeHub>`. The request deadline bounds only the time to the response head,
/// so the SSE stream body is not cut off by it.
pub fn app_with_hub(ctx: Ctx, hub: RealtimeHub) -> Router {
    let x_request_id = HeaderName::from_static("x-request-id");
    let state = AppState(ctx);
    let routes = routes::router()
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            REQUEST_TIMEOUT,
        ))
        .merge(routes::streaming_router())
        .layer(Extension(hub))
        .with_state(state.clone());
    middleware::edge(routes, &state.0)
        .layer(CatchPanicLayer::custom(panic_response))
        .layer(PropagateRequestIdLayer::new(x_request_id.clone()))
        .layer(
            TraceLayer::new_for_http()
                .make_span_with(|request: &Request<axum::body::Body>| {
                    let request_id = request
                        .headers()
                        .get("x-request-id")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default();
                    tracing::info_span!(
                        "request",
                        request_id,
                        method = %request.method(),
                        path = request.uri().path(),
                    )
                })
                .on_response(DefaultOnResponse::new().level(Level::INFO)),
        )
        .layer(SetRequestIdLayer::new(x_request_id, MakeRequestUuid))
        .layer(SetSensitiveRequestHeadersLayer::new([
            header::COOKIE,
            header::AUTHORIZATION,
        ]))
}

/// A handler panic becomes the generic `INTERNAL` body; the payload goes to the log only.
#[allow(
    clippy::needless_pass_by_value,
    reason = "signature fixed by CatchPanicLayer::custom"
)]
fn panic_response(payload: Box<dyn std::any::Any + Send + 'static>) -> Response<axum::body::Body> {
    let detail = payload
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| payload.downcast_ref::<&str>().copied())
        .unwrap_or("non-string panic payload");
    ApiError(AppError::internal(anyhow::anyhow!("handler panicked: {detail}"))).into_response()
}
