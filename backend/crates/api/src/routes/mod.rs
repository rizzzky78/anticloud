//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

mod admin_users;
mod audit;
pub(crate) mod cron;
mod downloads;
mod drive;
mod files;
mod folders;
mod groups;
mod health;
mod mentions;
mod notes;
mod notifications;
mod ops;
mod public_share;
pub(crate) mod scan;
mod search;
mod share_links;
mod shares;
mod tags;
mod uploads;
mod users;

use axum::Router;

use crate::AppState;

/// All routes of the API that run under the request deadline.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(admin_users::router())
        .merge(audit::router())
        .merge(drive::router())
        .merge(files::router())
        .merge(folders::router())
        .merge(groups::router())
        .merge(health::router())
        .merge(mentions::router())
        .merge(notes::router())
        .merge(notifications::router())
        .merge(ops::router())
        .merge(public_share::router())
        .merge(scan::router())
        .merge(search::router())
        .merge(share_links::router())
        .merge(shares::router())
        .merge(tags::router())
        .merge(users::router())
}

/// Routes whose bodies stream for as long as the transfer takes, or that run longer than the
/// deadline (the cron maintenance pass): mounted outside the request deadline
/// (`RUST_MIGRATION.md` R4 §2). Each guards against stalled clients itself.
pub fn streaming_router() -> Router<AppState> {
    Router::new()
        .merge(cron::router())
        .merge(downloads::router())
        .merge(public_share::streaming_router())
        .merge(uploads::router())
}
