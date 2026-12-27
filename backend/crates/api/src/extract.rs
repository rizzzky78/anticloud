//! Request extractors for identity and client address (R2.1, R2.3).
//!
//! [`CurrentUser`] rejects with `401 UNAUTHORIZED`, [`MaybeUser`] lets guests through (public
//! file links, share routes, the public browser) and [`RequireRole`] adds a system-role gate
//! (`403 FORBIDDEN`). The session is resolved once per request and cached in the request
//! extensions, so stacking extractors costs one Redis read. [`FileAccess`] is
//! `withPermission` (R3.5): it resolves the caller's level on the `{id}` file of the route;
//! [`UnlockedFile`] also asks for the file's password.
//! [`ValidJson`] and [`ValidQuery`] deserialise and `validator::Validate` a request (§7.4).
//! [`CronSecret`] guards the operational endpoints (`/api/metrics`, `/api/cron/expire`).

use std::marker::PhantomData;
use std::sync::Arc;

use anticloud_core::access::{AccessUser, require};
use anticloud_core::client_ip::{CLIENT_IP_HEADER, client_ip_from};
use anticloud_core::config::Config;
use anticloud_core::crypto::constant_time_eq;
use anticloud_core::error::AppError;
use anticloud_core::file_password::{is_file_locked, unlock_cookie_name, unlocked_files};
use anticloud_core::model::{File, Role};
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::{AuthUser, current_user};
use axum::Json;
use axum::extract::{FromRef, FromRequest, FromRequestParts, Query, RawPathParams, Request};
use axum::http::header::{AUTHORIZATION, COOKIE};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use secrecy::ExposeSecret;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use validator::{Validate, ValidationErrors, ValidationErrorsKind};

use crate::error::ApiError;

/// Value of the named cookie across all `Cookie` headers.
pub(crate) fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|line| line.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(n, v)| (n == name).then_some(v))
}

/// The resolved caller, cached per request.
#[derive(Clone)]
struct ResolvedUser(Option<AuthUser>);

/// Resolve (once) the caller of this request from its `Cookie` headers.
async fn resolve<S>(parts: &mut Parts, state: &S) -> Result<Option<AuthUser>, ApiError>
where
    S: Send + Sync,
    RedisHandle: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    if let Some(ResolvedUser(user)) = parts.extensions.get::<ResolvedUser>() {
        return Ok(user.clone());
    }
    // HTTP/2 may split cookies over several headers; join them as one `Cookie` line.
    let header = parts
        .headers
        .get_all(COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect::<Vec<_>>()
        .join("; ");
    let user = if header.is_empty() {
        None
    } else {
        let redis = RedisHandle::from_ref(state);
        let config = Arc::<Config>::from_ref(state);
        current_user(&redis, &config.better_auth_secret, &header).await?
    };
    parts.extensions.insert(ResolvedUser(user.clone()));
    Ok(user)
}

/// The signed-in caller; `401 UNAUTHORIZED` otherwise.
#[derive(Debug, Clone)]
pub struct CurrentUser(pub AuthUser);

impl<S> FromRequestParts<S> for CurrentUser
where
    S: Send + Sync,
    RedisHandle: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        resolve(parts, state)
            .await?
            .map(Self)
            .ok_or_else(|| ApiError(AppError::unauthorized()))
    }
}

/// The caller if signed in, `None` for guests.
#[derive(Debug, Clone)]
pub struct MaybeUser(pub Option<AuthUser>);

impl<S> FromRequestParts<S> for MaybeUser
where
    S: Send + Sync,
    RedisHandle: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        resolve(parts, state).await.map(Self)
    }
}

/// Minimum system role of a [`RequireRole`] gate.
pub trait MinRole {
    /// The lowest role let through.
    const ROLE: Role;
}

/// `ADMIN` or above.
#[derive(Debug, Clone, Copy)]
pub struct Admin;

impl MinRole for Admin {
    const ROLE: Role = Role::Admin;
}

/// `GUEST` or above (any resolved access, anonymous public files included).
#[derive(Debug, Clone, Copy)]
pub struct Guest;

impl MinRole for Guest {
    const ROLE: Role = Role::Guest;
}

/// `VIEWER` or above.
#[derive(Debug, Clone, Copy)]
pub struct Viewer;

impl MinRole for Viewer {
    const ROLE: Role = Role::Viewer;
}

/// `EDITOR` or above (file-level tiers only).
#[derive(Debug, Clone, Copy)]
pub struct Editor;

impl MinRole for Editor {
    const ROLE: Role = Role::Editor;
}

/// `SUPERADMIN` only.
#[derive(Debug, Clone, Copy)]
pub struct Superadmin;

impl MinRole for Superadmin {
    const ROLE: Role = Role::Superadmin;
}

/// A signed-in caller whose system role is at least `M::ROLE`: `401` without a session,
/// `403 FORBIDDEN` with the default message for a lower role (`actions/admin-users.ts`).
#[derive(Debug, Clone)]
pub struct RequireRole<M: MinRole>(pub AuthUser, PhantomData<M>);

impl<M: MinRole> RequireRole<M> {
    /// The verified caller.
    #[must_use]
    pub fn into_user(self) -> AuthUser {
        self.0
    }
}

impl<S, M> FromRequestParts<S> for RequireRole<M>
where
    S: Send + Sync,
    M: MinRole + Send + Sync,
    RedisHandle: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let CurrentUser(user) = CurrentUser::from_request_parts(parts, state).await?;
        if !user.role.at_least(M::ROLE) {
            return Err(ApiError(AppError::forbidden(
                "You do not have access to this resource",
            )));
        }
        Ok(Self(user, PhantomData))
    }
}

/// The caller's resolved level on the route's `{id}` file, at least `M::ROLE`
/// (`withPermission`): `404` when the file does not exist, `403 FORBIDDEN` below `M::ROLE`.
/// Guests resolve too, so `FileAccess<Guest>` serves public files. Soft-delete, expiry and the
/// read-only flag stay the handler's job (`core::access::write`), as in TS.
#[derive(Debug, Clone)]
pub struct FileAccess<M: MinRole> {
    /// The `{id}` path parameter.
    pub file_id: String,
    /// The caller, `None` for guests.
    pub user: Option<AuthUser>,
    /// The resolved level (at least `M::ROLE`).
    pub level: Role,
    marker: PhantomData<M>,
}

impl<S, M> FromRequestParts<S> for FileAccess<M>
where
    S: Send + Sync,
    M: MinRole + Send + Sync,
    RedisHandle: FromRef<S>,
    Arc<Config>: FromRef<S>,
    PgPool: FromRef<S>,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let params = RawPathParams::from_request_parts(parts, state)
            .await
            .map_err(|_| ApiError(AppError::not_found("File not found")))?;
        let file_id = params
            .iter()
            .find_map(|(name, value)| (name == "id").then(|| value.to_owned()))
            .ok_or_else(|| ApiError(AppError::not_found("File not found")))?;
        let user = resolve(parts, state).await?;
        let db = PgPool::from_ref(state);
        let redis = RedisHandle::from_ref(state);
        let access_user = user.as_ref().map(|u| AccessUser {
            id: &u.id,
            role: u.role,
        });
        let level = require(&db, &redis, access_user, &file_id, M::ROLE).await?;
        Ok(Self {
            file_id,
            user,
            level,
            marker: PhantomData,
        })
    }
}

/// [`FileAccess`] that also covers the file's access password: `403 FORBIDDEN` while a caller
/// below `ADMIN` level has not unlocked the file in this browser. For every route that reveals
/// what the locked detail page hides (note, versions, access list, checksum, Drive copy) or
/// changes it (note, tags, version restore).
#[derive(Debug, Clone)]
pub struct UnlockedFile<M: MinRole>(pub FileAccess<M>);

impl<S, M> FromRequestParts<S> for UnlockedFile<M>
where
    S: Send + Sync,
    M: MinRole + Send + Sync,
    RedisHandle: FromRef<S>,
    Arc<Config>: FromRef<S>,
    PgPool: FromRef<S>,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let access = FileAccess::<M>::from_request_parts(parts, state).await?;
        let db = PgPool::from_ref(state);
        let config = Arc::<Config>::from_ref(state);
        assert_unlocked(&db, &config, &parts.headers, &access.file_id, access.level).await?;
        Ok(Self(access))
    }
}

/// The check of [`UnlockedFile`], for routes without the file id in their path: `level` is the
/// caller's resolved level on the file.
pub(crate) async fn assert_unlocked(
    db: &PgPool,
    config: &Config,
    headers: &HeaderMap,
    file_id: &str,
    level: Role,
) -> Result<(), AppError> {
    let file = File::find(db, file_id)
        .await?
        .ok_or_else(|| AppError::not_found("File not found"))?;
    let unlock = cookie(headers, &unlock_cookie_name(file_id));
    let hash = file.access_password_hash.as_deref();
    if is_file_locked(file_id, hash, level, unlock, &config.better_auth_secret) {
        return Err(AppError::file_locked());
    }
    Ok(())
}

/// Clear the `locked` flag of listed files this browser has unlocked with their password.
pub(crate) async fn lift_unlocked<'a>(
    db: &PgPool,
    config: &Config,
    headers: &HeaderMap,
    files: impl Iterator<Item = (&'a str, &'a mut bool)>,
) -> Result<(), AppError> {
    let mut locks: Vec<_> = files.filter(|(_, locked)| **locked).collect();
    let cookies: Vec<(String, String)> = locks
        .iter()
        .filter_map(|(id, _)| {
            let value = cookie(headers, &unlock_cookie_name(id))?;
            Some(((*id).to_owned(), value.to_owned()))
        })
        .collect();
    let unlocked = unlocked_files(db, &config.better_auth_secret, &cookies).await?;
    for (id, locked) in &mut locks {
        if unlocked.contains(*id) {
            **locked = false;
        }
    }
    Ok(())
}

/// Trusted client address from `X-Client-IP` (set by the Caddy gateway), or `"unknown"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientIp(pub String);

impl<S: Send + Sync> FromRequestParts<S> for ClientIp {
    type Rejection = std::convert::Infallible;

    fn from_request_parts(
        parts: &mut Parts,
        _state: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        let ip = client_ip_from(parts.headers.get(CLIENT_IP_HEADER).and_then(|v| v.to_str().ok()));
        std::future::ready(Ok(Self(ip)))
    }
}

/// A JSON body deserialised into `T` and validated: `400 BAD_REQUEST` with the first field
/// message, or `"Invalid request body"` when it does not parse (no serde internals leak).
#[derive(Debug, Clone)]
pub struct ValidJson<T>(pub T);

impl<S, T> FromRequest<S> for ValidJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Validate,
{
    type Rejection = ApiError;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let Json(value) = Json::<T>::from_request(req, state)
            .await
            .map_err(|_| ApiError(AppError::bad_request("Invalid request body")))?;
        validated(value).map(Self)
    }
}

/// Query parameters deserialised into `T` and validated, like [`ValidJson`]
/// (`"Invalid query parameters"` when they do not parse).
#[derive(Debug, Clone)]
pub struct ValidQuery<T>(pub T);

impl<S, T> FromRequestParts<S> for ValidQuery<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Validate,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        let Query(value) = Query::<T>::from_request_parts(parts, state)
            .await
            .map_err(|_| ApiError(AppError::bad_request("Invalid query parameters")))?;
        validated(value).map(Self)
    }
}

/// Paging and search of a list endpoint.
#[derive(Debug, Deserialize, Validate, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ListQuery {
    /// Only rows matching this text (case-insensitive); blank lists everything.
    #[validate(length(max = 200, message = "Search is too long"))]
    pub q: Option<String>,
    /// `nextCursor` of the previous page.
    #[validate(length(max = 512, message = "Invalid cursor"))]
    pub cursor: Option<String>,
    /// Page size, 1 to 100 (default 50).
    #[validate(range(min = 1, max = 100, message = "Limit must be between 1 and 100"))]
    pub limit: Option<i64>,
}

impl ListQuery {
    /// The requested page size or the default.
    #[must_use]
    pub fn limit(&self) -> i64 {
        self.limit.unwrap_or(50)
    }
}

fn validated<T: Validate>(value: T) -> Result<T, ApiError> {
    value
        .validate()
        .map(|()| value)
        .map_err(|errors| ApiError(AppError::bad_request(first_message(&errors))))
}

/// The first validation message, by field name.
///
/// ponytail: `ValidationErrors` is a `HashMap`, so "first" is the alphabetically first field,
/// not declaration order like zod's first issue; a field-order list is the upgrade if a
/// client ever depends on which of several messages it gets.
fn first_message(errors: &ValidationErrors) -> String {
    let mut fields: Vec<_> = errors.errors().iter().collect();
    fields.sort_by(|a, b| a.0.cmp(b.0));
    for (field, kind) in fields {
        let message = match kind {
            ValidationErrorsKind::Field(list) => list.first().map(|error| {
                error
                    .message
                    .as_ref()
                    .map_or_else(|| format!("{field} is invalid"), ToString::to_string)
            }),
            ValidationErrorsKind::Struct(inner) => Some(first_message(inner)),
            ValidationErrorsKind::List(items) => items.values().next().map(|inner| first_message(inner)),
        };
        if let Some(message) = message {
            return message;
        }
    }
    "Invalid request".to_owned()
}

/// The caller presented `Authorization: Bearer <CRON_SECRET>` (`hasBearerSecret`): the
/// scheduler and the metrics scraper, never a browser. Otherwise a plain-text
/// `401 Unauthorized`, the body the TS cron and metrics routes answer.
///
/// Both sides are hashed with SHA-256 before the constant-time comparison (`safeEqual`), so
/// neither the content nor the length of the secret leaks through timing.
#[derive(Debug, Clone, Copy)]
pub struct CronSecret;

impl<S> FromRequestParts<S> for CronSecret
where
    S: Send + Sync,
    Arc<Config>: FromRef<S>,
{
    type Rejection = Response;

    fn from_request_parts(
        parts: &mut Parts,
        state: &S,
    ) -> impl Future<Output = Result<Self, Self::Rejection>> + Send {
        let config = Arc::<Config>::from_ref(state);
        let presented = parts
            .headers
            .get(AUTHORIZATION)
            .map_or(&b""[..], axum::http::HeaderValue::as_bytes);
        let expected = format!("Bearer {}", config.cron_secret.expose_secret());
        let valid = constant_time_eq(&Sha256::digest(presented), &Sha256::digest(expected.as_bytes()));
        std::future::ready(if valid {
            Ok(Self)
        } else {
            Err((StatusCode::UNAUTHORIZED, "Unauthorized").into_response())
        })
    }
}
