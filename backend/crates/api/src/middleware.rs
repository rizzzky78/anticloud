//! Edge middleware (R2.3; port of `proxy.ts` and the `next.config.ts` headers).
//!
//! [`edge`] wraps the routes with, outermost first: security headers → metrics counter →
//! CSRF origin check → app-only content gate → token-route throttle. The client address needs
//! no layer: Caddy always overwrites `X-Client-IP`, and [`crate::extract::ClientIp`] reads it.

use std::sync::Arc;

use anticloud_core::client_ip::{CLIENT_IP_HEADER, client_ip_from};
use anticloud_core::config::Config;
use anticloud_core::crypto::constant_time_eq;
use anticloud_core::ctx::Ctx;
use anticloud_core::error::AppError;
use anticloud_core::rate_limit::{TOKEN_ROUTE_RATE_LIMIT, check_rate_limit, token_route_key};
use anticloud_core::redis::RedisHandle;
use anticloud_core::telemetry::incr_metric;
use axum::Router;
use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, header};
use axum::middleware::{Next, from_fn, from_fn_with_state};
use axum::response::{IntoResponse, Redirect, Response};
use secrecy::ExposeSecret;

use crate::error::ApiError;

/// Header that exempts Next.js server-to-server calls from the CSRF check.
pub const INTERNAL_SECRET_HEADER: &str = "x-internal-secret";

/// What the edge layers need, computed once per process.
struct Edge {
    config: Arc<Config>,
    origins: Vec<String>,
    redis: RedisHandle,
}

/// Wrap `router` with the edge layers (order per `RUST_MIGRATION.md` R2 §4).
pub fn edge(router: Router, ctx: &Ctx) -> Router {
    let edge = Arc::new(Edge {
        origins: ctx.config.app_origins(),
        config: ctx.config.clone(),
        redis: ctx.redis.clone(),
    });
    router
        .layer(from_fn_with_state(edge.clone(), token_route_throttle))
        .layer(from_fn_with_state(edge.clone(), app_only_content))
        .layer(from_fn_with_state(edge.clone(), csrf))
        .layer(from_fn_with_state(edge, metrics))
        .layer(from_fn(security_headers))
}

/// Headers of `next.config.ts` applied to every response unless the route set its own.
const SECURITY_HEADERS: [(&str, &str); 5] = [
    ("x-content-type-options", "nosniff"),
    ("referrer-policy", "strict-origin-when-cross-origin"),
    (
        "permissions-policy",
        "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()",
    ),
    ("strict-transport-security", "max-age=63072000; includeSubDomains"),
    ("x-frame-options", "SAMEORIGIN"),
];

fn set_default(headers: &mut HeaderMap, name: &'static str, value: &'static str) {
    headers
        .entry(HeaderName::from_static(name))
        .or_insert(HeaderValue::from_static(value));
}

/// First `X-Forwarded-Proto` entry is `https` (proxy.ts `isHttps`; the tunnel sets it).
fn forwarded_https(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(',').next())
        .is_some_and(|proto| proto.trim() == "https")
}

/// Security headers on every response; COOP only over HTTPS; JSON is `no-store` by default.
async fn security_headers(request: Request, next: Next) -> Response {
    let https = forwarded_https(request.headers());
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    for (name, value) in SECURITY_HEADERS {
        set_default(headers, name, value);
    }
    if https {
        set_default(headers, "cross-origin-opener-policy", "same-origin");
    }
    let is_json = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("application/json"));
    if is_json {
        set_default(headers, "cache-control", "no-store");
    }
    response
}

/// Paths that are not user traffic: the metrics scrape and the container probes.
fn is_uncounted(path: &str) -> bool {
    matches!(path, "/api/metrics" | "/healthz" | "/readyz")
}

/// `metrics:http_requests_total` per request and `metrics:http_errors_total` per 5xx,
/// fire-and-forget (`proxy.ts`, `instrumentation.ts#onRequestError`).
async fn metrics(State(edge): State<Arc<Edge>>, request: Request, next: Next) -> Response {
    let counted = !is_uncounted(request.uri().path());
    if counted {
        incr_metric(&edge.redis, "http_requests_total");
    }
    let response = next.run(request).await;
    if counted && response.status().is_server_error() {
        incr_metric(&edge.redis, "http_errors_total");
    }
    response
}

fn is_mutating(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    )
}

/// The request carries the internal secret (Next.js server actions, already origin-checked).
fn has_internal_secret(headers: &HeaderMap, config: &Config) -> bool {
    headers.get(INTERNAL_SECRET_HEADER).is_some_and(|v| {
        constant_time_eq(
            v.as_bytes(),
            config.internal_api_secret.expose_secret().as_bytes(),
        )
    })
}

/// CSRF: mutating requests need an `Origin` of the app's own (`proxy.ts`,
/// `lib/request-origin.ts#crossOriginRejection`).
async fn csrf(State(edge): State<Arc<Edge>>, request: Request, next: Next) -> Response {
    if is_mutating(request.method()) && !has_internal_secret(request.headers(), &edge.config) {
        let origin = request
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok());
        if !origin.is_some_and(|o| edge.origins.iter().any(|allowed| allowed == o)) {
            return ApiError(AppError::forbidden("Cross-origin request blocked")).into_response();
        }
    }
    next.run(request).await
}

/// Authenticated file bytes and job outputs; public permanent URLs are excluded on purpose.
fn is_app_only_content(path: &str) -> bool {
    path == "/api/files"
        || (path.starts_with("/api/files/") && !path.starts_with("/api/files/p/"))
        || path.starts_with("/api/jobs/")
}

/// Made by one of the app's own pages (`isFromAppPage`): `Sec-Fetch-Site: same-origin`, or,
/// on plain-HTTP origins without Sec-Fetch, a Referer from an app origin.
fn is_from_app_page(headers: &HeaderMap, origins: &[String]) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        return site.as_bytes() == b"same-origin";
    }
    headers
        .get(header::REFERER)
        .and_then(|v| v.to_str().ok())
        .and_then(|r| url::Url::parse(r).ok())
        .is_some_and(|r| origins.contains(&r.origin().ascii_serialization()))
}

/// A top-level navigation (`isDocumentNavigation`).
fn is_document_navigation(headers: &HeaderMap) -> bool {
    if let Some(dest) = headers.get("sec-fetch-dest") {
        return dest.as_bytes() == b"document";
    }
    headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|accept| accept.contains("text/html"))
}

/// `/api/files/<id>` with exactly one segment after `/api/files/`.
fn file_id(path: &str) -> Option<&str> {
    path.strip_prefix("/api/files/")
        .filter(|id| !id.is_empty() && !id.contains('/'))
}

/// App-only content gate (`proxy.ts`): file bytes are served only to the app's own pages.
/// A refused tab on `/api/files/<id>` lands on the in-app viewer instead of an error.
async fn app_only_content(State(edge): State<Arc<Edge>>, request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let is_read = matches!(*request.method(), Method::GET | Method::HEAD);
    if !is_read || !is_app_only_content(path) {
        return next.run(request).await;
    }
    if !is_from_app_page(request.headers(), &edge.origins) {
        if let Some(id) = file_id(path)
            && is_document_navigation(request.headers())
        {
            return Redirect::to(&format!("/view/{id}")).into_response();
        }
        let mut response = ApiError(AppError::forbidden(
            "Files can only be opened from inside Anticloud",
        ))
        .into_response();
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return response;
    }
    let mut response = next.run(request).await;
    response.headers_mut().insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    response
}

/// Anonymous bearer-token routes (share links, permanent URLs).
fn is_token_route(path: &str) -> bool {
    path.starts_with("/api/s/")
        || path.starts_with("/api/files/p/")
        || path.starts_with("/api/v1/public/share/")
}

/// Per-address throttle on token routes; fails open so a Redis outage never takes shared
/// links down (`proxy.ts`).
async fn token_route_throttle(State(edge): State<Arc<Edge>>, request: Request, next: Next) -> Response {
    if !is_token_route(request.uri().path()) {
        return next.run(request).await;
    }
    let ip = client_ip_from(
        request
            .headers()
            .get(CLIENT_IP_HEADER)
            .and_then(|v| v.to_str().ok()),
    );
    match check_rate_limit(&edge.redis, &token_route_key(&ip), TOKEN_ROUTE_RATE_LIMIT).await {
        Ok(limit) if !limit.allowed => {
            let mut response = ApiError(AppError::rate_limited()).into_response();
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(limit.reset_in));
            response
        }
        Ok(_) => next.run(request).await,
        Err(err) => {
            tracing::warn!(error = ?err.source_error(), "token-route throttle unavailable, failing open");
            next.run(request).await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&'static str, &'static str)]) -> HeaderMap {
        pairs
            .iter()
            .map(|(k, v)| (HeaderName::from_static(k), HeaderValue::from_static(v)))
            .collect()
    }

    #[test]
    fn path_classes_match_proxy_ts() {
        assert!(is_app_only_content("/api/files"));
        assert!(is_app_only_content("/api/files/abc"));
        assert!(is_app_only_content("/api/jobs/j1/output"));
        assert!(!is_app_only_content("/api/files/p/abc"));
        assert!(!is_app_only_content("/api/filesx"));
        assert!(is_token_route("/api/s/tok"));
        assert!(is_token_route("/api/files/p/abc"));
        assert!(!is_token_route("/api/files/abc"));
        assert!(is_token_route("/api/v1/public/share/tok"));
        assert_eq!(file_id("/api/files/abc"), Some("abc"));
        assert_eq!(file_id("/api/files/abc/versions"), None);
        assert_eq!(file_id("/api/files/"), None);
    }

    #[test]
    fn app_page_detection_matches_proxy_ts() {
        let origins = vec!["http://10.0.0.5:3070".to_owned()];
        assert!(is_from_app_page(
            &headers(&[("sec-fetch-site", "same-origin")]),
            &origins
        ));
        assert!(!is_from_app_page(
            &headers(&[
                ("sec-fetch-site", "none"),
                ("referer", "http://10.0.0.5:3070/files")
            ]),
            &origins
        ));
        assert!(is_from_app_page(
            &headers(&[("referer", "http://10.0.0.5:3070/files/x")]),
            &origins
        ));
        assert!(!is_from_app_page(
            &headers(&[("referer", "http://evil.test/")]),
            &origins
        ));
        assert!(!is_from_app_page(&headers(&[("referer", "not a url")]), &origins));
        assert!(!is_from_app_page(&HeaderMap::new(), &origins));

        assert!(is_document_navigation(&headers(&[(
            "sec-fetch-dest",
            "document"
        )])));
        assert!(!is_document_navigation(&headers(&[
            ("sec-fetch-dest", "image"),
            ("accept", "text/html")
        ])));
        assert!(is_document_navigation(&headers(&[("accept", "text/html,*/*")])));
        assert!(forwarded_https(&headers(&[("x-forwarded-proto", "https, http")])));
        assert!(!forwarded_https(&headers(&[("x-forwarded-proto", "http")])));
    }
}
