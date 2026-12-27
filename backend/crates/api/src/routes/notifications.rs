//! Notifications (R6.2 stream, R6.3 CRUD; ports of `app/api/notifications/stream/route.ts`
//! and `actions/notifications.ts`). Every route is the signed-in caller's own data.

use std::convert::Infallible;
use std::time::Duration;

use anticloud_core::notifications::{self, ListNotifications, NotificationPage};
use anticloud_core::rate_limit::{RateLimit, check_rate_limit};
use anticloud_core::realtime::RealtimeHub;
use anticloud_core::redis::RedisHandle;
use axum::extract::{Path, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use futures::{StreamExt, stream};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::{IntoParams, ToSchema};
use validator::Validate;

use super::tags::access_user;
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{CurrentUser, ValidQuery};

/// Reconnect delay announced in the first frame.
const RETRY: Duration = Duration::from_secs(5);
/// Comment heartbeat that keeps idle streams open through proxies.
const HEARTBEAT: Duration = Duration::from_secs(25);
/// How long one stream lives. The browser then reconnects by itself, which checks the session
/// again: a disabled or signed-out account stops receiving within this time.
const STREAM_LIFETIME: Duration = Duration::from_mins(5);
/// Stream opens per user (`sse:<userId>`): a reconnect storm or a script opening streams in
/// a loop must not pin subscriptions.
const STREAM_RATE_LIMIT: RateLimit = RateLimit {
    max: 30,
    window_seconds: 60,
};

/// Notification routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/notifications/stream", get(stream_notifications))
        .route("/api/v1/notifications", get(list))
        .route("/api/v1/notifications/unread-count", get(unread_count))
        .route("/api/v1/notifications/read-all", post(mark_all_read))
        .route("/api/v1/notifications/{id}/read", post(mark_read))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(stream_notifications, list, mark_read, mark_all_read, unread_count))]
pub(crate) struct ApiDoc;

/// `GET /api/notifications/stream` query: none. Server-Sent Events of the caller's new
/// notifications: first frame `retry: 5000` / `event: ready` / `data: {}`, then one
/// `event: notification` per payload, and a `: ping` comment every 25 s. Clients reconnect
/// automatically and re-sync the unread count on `ready`.
#[utoipa::path(
    get,
    path = "/api/notifications/stream",
    tag = "notifications",
    responses(
        (status = 200, description = "text/event-stream of notification payloads", content_type = "text/event-stream"),
        (status = 401, description = "Not signed in"),
        (status = 429, description = "Too many stream opens; see Retry-After"),
    )
)]
pub async fn stream_notifications(
    CurrentUser(user): CurrentUser,
    State(redis): State<RedisHandle>,
    Extension(hub): Extension<RealtimeHub>,
) -> Response {
    // Fails open, like TS: a Redis hiccup must not take notifications down.
    let key = format!("sse:{}", user.id);
    if let Ok(limit) = check_rate_limit(&redis, &key, STREAM_RATE_LIMIT).await
        && !limit.allowed
    {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, limit.reset_in.to_string())],
        )
            .into_response();
    }

    let ready = Event::default().retry(RETRY).event("ready").data("{}");
    let events = stream::once(async move { Ok::<_, Infallible>(ready) })
        .chain(
            hub.subscribe(&user.id)
                .into_stream()
                .map(|payload| Ok(Event::default().event("notification").data(payload))),
        )
        .take_until(Box::pin(tokio::time::sleep(STREAM_LIFETIME)));
    let sse = Sse::new(events).keep_alive(KeepAlive::new().interval(HEARTBEAT).text("ping"));
    (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/event-stream; charset=utf-8"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-cache, no-transform"),
            ),
            (
                header::HeaderName::from_static("x-accel-buffering"),
                HeaderValue::from_static("no"),
            ),
        ],
        sse,
    )
        .into_response()
}

fn default_limit() -> u16 {
    50
}

/// `GET /api/v1/notifications` query (`getNotificationsSchema`).
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
pub struct ListQuery {
    /// Only unread notifications.
    #[serde(default)]
    unread_only: bool,
    /// Page size (1–100, default 50).
    #[serde(default = "default_limit")]
    #[validate(range(min = 1, max = 100, message = "limit must be between 1 and 100"))]
    limit: u16,
    /// `nextCursor` of the previous page.
    #[validate(length(min = 1, max = 128, message = "Invalid cursor"))]
    cursor: Option<String>,
}

/// The caller's notifications, newest first.
#[utoipa::path(
    get,
    path = "/api/v1/notifications",
    tag = "notifications",
    params(ListQuery),
    responses((status = 200, body = NotificationPage), (status = 401, description = "Not signed in"))
)]
pub async fn list(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    ValidQuery(query): ValidQuery<ListQuery>,
) -> ApiResult<Json<NotificationPage>> {
    let params = ListNotifications {
        unread_only: query.unread_only,
        limit: query.limit,
        cursor: query.cursor,
    };
    Ok(Json(notifications::list(&db, access_user(&user), &params).await?))
}

/// `{ "success": true }`, the TS action result of every mutation here.
#[derive(Debug, Serialize, ToSchema)]
pub struct Success {
    /// Always `true`.
    pub success: bool,
}

/// Mark one notification read (idempotent).
#[utoipa::path(
    post,
    path = "/api/v1/notifications/{id}/read",
    tag = "notifications",
    params(("id" = String, Path, description = "Notification id")),
    responses((status = 200, body = Success), (status = 404, description = "Not the caller's notification"))
)]
pub async fn mark_read(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
    Path(id): Path<String>,
) -> ApiResult<Json<Success>> {
    notifications::mark_read(&db, &user.id, &id).await?;
    Ok(Json(Success { success: true }))
}

/// Mark every unread notification of the caller read.
#[utoipa::path(
    post,
    path = "/api/v1/notifications/read-all",
    tag = "notifications",
    responses((status = 200, body = Success))
)]
pub async fn mark_all_read(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
) -> ApiResult<Json<Success>> {
    notifications::mark_all_read(&db, &user.id).await?;
    Ok(Json(Success { success: true }))
}

/// Unread badge count.
#[derive(Debug, Serialize, ToSchema)]
pub struct UnreadCount {
    /// Unread notifications of the caller.
    pub count: i64,
}

/// The caller's unread notification count.
#[utoipa::path(
    get,
    path = "/api/v1/notifications/unread-count",
    tag = "notifications",
    responses((status = 200, body = UnreadCount))
)]
pub async fn unread_count(
    CurrentUser(user): CurrentUser,
    State(db): State<PgPool>,
) -> ApiResult<Json<UnreadCount>> {
    Ok(Json(UnreadCount {
        count: notifications::unread_count(&db, &user.id).await?,
    }))
}
