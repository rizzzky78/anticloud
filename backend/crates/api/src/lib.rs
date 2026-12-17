//! Anticloud HTTP API.
//!
//! A thin adapter over `anticloud-core`: extract, call one service, map the result
//! (`RUST_MIGRATION.md` §7.4). `app()` is public so tests can drive the router with
//! `tower::ServiceExt::oneshot` without a socket.

pub mod error;
pub mod routes;

use axum::Router;

/// Build the full router. Middleware and state arrive with R0.5 and R2.3.
pub fn app() -> Router {
    routes::router()
}
