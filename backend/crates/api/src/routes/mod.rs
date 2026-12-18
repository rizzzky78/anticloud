//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

mod health;
mod shares;

use axum::Router;

use crate::AppState;

/// All routes of the API.
pub fn router() -> Router<AppState> {
    Router::new().merge(health::router()).merge(shares::router())
}
