//! Route registration point. Each work package adds one `pub(crate) mod <domain>;` and one
//! `.merge(<domain>::router())` line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).
//! Modules are `pub(crate)` so `crate::openapi` can merge their `ApiDoc`.

pub(crate) mod audit;
pub(crate) mod downloads;
pub(crate) mod files;
pub(crate) mod folders;
pub(crate) mod groups;
pub(crate) mod health;
pub(crate) mod mentions;
pub(crate) mod notes;
pub(crate) mod notifications;
pub(crate) mod public_share;
pub(crate) mod search;
pub(crate) mod share_links;
pub(crate) mod shares;
pub(crate) mod tags;
pub(crate) mod uploads;

use axum::Router;

use crate::AppState;

/// All routes of the API that run under the request deadline.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(audit::router())
        .merge(files::router())
        .merge(folders::router())
        .merge(groups::router())
        .merge(health::router())
        .merge(mentions::router())
        .merge(notes::router())
        .merge(notifications::router())
        .merge(public_share::router())
        .merge(search::router())
        .merge(share_links::router())
        .merge(shares::router())
        .merge(tags::router())
}

/// Routes whose bodies stream for as long as the transfer takes: mounted outside the request
/// deadline (`RUST_MIGRATION.md` R4 §2). Each guards against stalled clients itself.
pub fn streaming_router() -> Router<AppState> {
    Router::new()
        .merge(downloads::router())
        .merge(public_share::streaming_router())
        .merge(uploads::router())
}
