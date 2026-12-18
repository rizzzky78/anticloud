//! Request extractors for identity and client address (R2.1, R2.3).
//!
//! [`CurrentUser`] rejects with `401 UNAUTHORIZED`, [`MaybeUser`] lets guests through (public
//! file links, share routes, the public browser) and [`RequireRole`] adds a system-role gate
//! (`403 FORBIDDEN`). The session is resolved once per request and cached in the request
//! extensions, so stacking extractors costs one Redis read.

use std::marker::PhantomData;
use std::sync::Arc;

use anticloud_core::client_ip::{CLIENT_IP_HEADER, client_ip_from};
use anticloud_core::config::Config;
use anticloud_core::error::AppError;
use anticloud_core::model::Role;
use anticloud_core::redis::RedisHandle;
use anticloud_core::session::{AuthUser, current_user};
use axum::extract::{FromRef, FromRequestParts};
use axum::http::header::COOKIE;
use axum::http::request::Parts;

use crate::error::ApiError;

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
