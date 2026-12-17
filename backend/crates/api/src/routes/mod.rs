//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

use axum::Router;

/// All routes of the API.
pub fn router() -> Router {
    Router::new()
}
