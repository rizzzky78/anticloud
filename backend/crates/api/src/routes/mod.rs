//! Route registration point. Each work package adds one `.merge(<domain>::router())`
//! line here, in alphabetical order (`RUST_MIGRATION.md` §9.4).

mod groups;
mod health;
mod public_share;
mod share_links;
mod shares;

use axum::Router;

use crate::AppState;

/// All routes of the API.
pub fn router() -> Router<AppState> {
    Router::new()
        .merge(groups::router())
        .merge(health::router())
        .merge(public_share::router())
        .merge(share_links::router())
        .merge(shares::router())
}
