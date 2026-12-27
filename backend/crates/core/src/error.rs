//! The single error type of the backend and its client-safe wire shape.
//!
//! Port of `lib/result.ts`: the same stable codes, the same HTTP statuses and the same
//! `{ code, message }` body, so the Next.js client handles Rust errors exactly like the
//! TypeScript ones did. Only `code` and `message` ever leave the process; the optional
//! `source` exists for logs.

use std::borrow::Cow;
use std::fmt;

use serde::Serialize;

/// Stable, client-safe error codes (mirror of `AppErrorCode` in `lib/result.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AppErrorCode {
    /// Invalid input.
    BadRequest,
    /// No valid session.
    Unauthorized,
    /// Authenticated but not allowed.
    Forbidden,
    /// Missing, or hidden to avoid existence enumeration.
    NotFound,
    /// Name clash, version conflict or uniqueness violation.
    Conflict,
    /// Rate limit exceeded.
    RateLimited,
    /// The resource is read-only.
    ReadOnly,
    /// Content is awaiting an antivirus verdict.
    ScanPending,
    /// Content was flagged by the antivirus scanner.
    Infected,
    /// Anything unexpected; details stay in the logs.
    Internal,
}

impl AppErrorCode {
    /// HTTP status for this code (same table as `STATUS` in `lib/result.ts`).
    #[must_use]
    pub const fn status(self) -> u16 {
        match self {
            Self::BadRequest => 400,
            Self::Unauthorized => 401,
            Self::Forbidden => 403,
            Self::NotFound => 404,
            Self::Conflict => 409,
            Self::RateLimited => 429,
            Self::ReadOnly | Self::ScanPending | Self::Infected => 423,
            Self::Internal => 500,
        }
    }
}

/// The only shape that is ever serialised to a client.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
pub struct ApiErrorBody {
    /// Stable machine code.
    pub code: AppErrorCode,
    /// Safe, human-readable message.
    pub message: String,
}

/// Expected or unexpected failure of a backend operation.
pub struct AppError {
    code: AppErrorCode,
    message: Cow<'static, str>,
    source: Option<anyhow::Error>,
}

/// Convenience alias used by every service.
pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    /// Build an error with an explicit code and message.
    pub fn new(code: AppErrorCode, message: impl Into<Cow<'static, str>>) -> Self {
        Self {
            code,
            message: message.into(),
            source: None,
        }
    }

    /// `400 BAD_REQUEST`.
    pub fn bad_request(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(AppErrorCode::BadRequest, message)
    }

    /// `401 UNAUTHORIZED` with the default message.
    #[must_use]
    pub fn unauthorized() -> Self {
        Self::new(AppErrorCode::Unauthorized, "Authentication required")
    }

    /// `403 FORBIDDEN`.
    pub fn forbidden(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(AppErrorCode::Forbidden, message)
    }

    /// `404 NOT_FOUND`.
    pub fn not_found(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(AppErrorCode::NotFound, message)
    }

    /// `409 CONFLICT`.
    pub fn conflict(message: impl Into<Cow<'static, str>>) -> Self {
        Self::new(AppErrorCode::Conflict, message)
    }

    /// `429 RATE_LIMITED` with the default message.
    #[must_use]
    pub fn rate_limited() -> Self {
        Self::new(AppErrorCode::RateLimited, "Too many requests")
    }

    /// `423 READ_ONLY` with the default message.
    #[must_use]
    pub fn read_only() -> Self {
        Self::new(AppErrorCode::ReadOnly, "This resource is read-only")
    }

    /// `423 SCAN_PENDING` with the default message.
    #[must_use]
    pub fn scan_pending() -> Self {
        Self::new(
            AppErrorCode::ScanPending,
            "This file is being scanned for viruses. Try again shortly.",
        )
    }

    /// `423 INFECTED` with the default message.
    #[must_use]
    pub fn infected() -> Self {
        Self::new(
            AppErrorCode::Infected,
            "This file was flagged by the antivirus scanner and is blocked.",
        )
    }

    /// `403 FORBIDDEN`: the file has an access password this browser has not entered yet.
    #[must_use]
    pub fn file_locked() -> Self {
        Self::forbidden("This file is password-protected. Enter its password first")
    }

    /// `500 INTERNAL`: the client sees a generic message, `source` is kept for the logs.
    pub fn internal(source: impl Into<anyhow::Error>) -> Self {
        Self {
            code: AppErrorCode::Internal,
            message: Cow::Borrowed("Internal server error"),
            source: Some(source.into()),
        }
    }

    /// Stable code of this error.
    #[must_use]
    pub const fn code(&self) -> AppErrorCode {
        self.code
    }

    /// HTTP status of this error.
    #[must_use]
    pub const fn status(&self) -> u16 {
        self.code.status()
    }

    /// Client-safe message.
    #[must_use]
    pub fn message(&self) -> &str {
        &self.message
    }

    /// Underlying cause, for logging only.
    #[must_use]
    pub fn source_error(&self) -> Option<&anyhow::Error> {
        self.source.as_ref()
    }

    /// The `{ code, message }` body; never contains the source.
    #[must_use]
    pub fn body(&self) -> ApiErrorBody {
        ApiErrorBody {
            code: self.code,
            message: self.message.to_string(),
        }
    }
}

impl fmt::Debug for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppError")
            .field("code", &self.code)
            .field("message", &self.message)
            .field("source", &self.source)
            .finish()
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for AppError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_ref()
            .map(|e| e.as_ref() as &(dyn std::error::Error + 'static))
    }
}

/// Postgres SQLSTATE for `unique_violation`.
const UNIQUE_VIOLATION: &str = "23505";

impl From<sqlx::Error> for AppError {
    fn from(err: sqlx::Error) -> Self {
        if let sqlx::Error::Database(db) = &err
            && db.code().as_deref() == Some(UNIQUE_VIOLATION)
        {
            return Self {
                source: Some(err.into()),
                ..Self::conflict("Conflict")
            };
        }
        Self::internal(err)
    }
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        Self::internal(err)
    }
}

impl From<serde_json::Error> for AppError {
    fn from(err: serde_json::Error) -> Self {
        Self::internal(err)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses_match_lib_result_ts() {
        let table = [
            (AppErrorCode::BadRequest, 400),
            (AppErrorCode::Unauthorized, 401),
            (AppErrorCode::Forbidden, 403),
            (AppErrorCode::NotFound, 404),
            (AppErrorCode::Conflict, 409),
            (AppErrorCode::RateLimited, 429),
            (AppErrorCode::ReadOnly, 423),
            (AppErrorCode::ScanPending, 423),
            (AppErrorCode::Infected, 423),
            (AppErrorCode::Internal, 500),
        ];
        for (code, status) in table {
            assert_eq!(code.status(), status, "{code:?}");
        }
    }

    #[test]
    fn internal_errors_never_leak_their_source() {
        let err = AppError::from(sqlx::Error::RowNotFound);
        let body = serde_json::to_value(err.body()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "code": "INTERNAL", "message": "Internal server error" })
        );
        assert!(err.source_error().is_some());
    }

    #[test]
    fn codes_serialise_like_typescript() {
        let body = serde_json::to_value(AppError::scan_pending().body()).unwrap();
        assert_eq!(body["code"], "SCAN_PENDING");
    }
}
