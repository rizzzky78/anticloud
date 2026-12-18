//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

mod audit;
mod health;
mod mentions;
mod notes;
mod notifications;
mod search;
mod tags;

use axum::Router;

use crate::AppState;

/// All routes of the API.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(audit::router())
        .merge(health::router())
        .merge(mentions::router())
        .merge(notes::router())
        .merge(notifications::router())
        .merge(search::router())
        .merge(tags::router())
}
