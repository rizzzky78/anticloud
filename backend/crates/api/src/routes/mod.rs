//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

mod audit;
mod downloads;
mod files;
mod folders;
mod health;
mod mentions;
mod notes;
mod notifications;
mod search;
mod tags;
mod uploads;

use axum::Router;

use crate::AppState;

/// All routes of the API that run under the request deadline.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(audit::router())
        .merge(files::router())
        .merge(folders::router())
        .merge(health::router())
        .merge(mentions::router())
        .merge(notes::router())
        .merge(notifications::router())
        .merge(search::router())
        .merge(tags::router())
}

/// Routes whose bodies stream for as long as the transfer takes: mounted outside the request
/// deadline (`RUST_MIGRATION.md` R4 §2). Each guards against stalled clients itself.
pub fn streaming_router() -> Router<AppState> {
    Router::new().merge(downloads::router()).merge(uploads::router())
}
