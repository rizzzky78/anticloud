//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

mod files;
mod folders;
mod health;

use axum::Router;

use crate::AppState;

/// All routes of the API.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(files::router())
        .merge(folders::router())
        .merge(health::router())
}
