//! HTTP mapping for [`AppError`].
//!
//! The orphan rule forbids implementing axum's `IntoResponse` for a core type here, so
//! handlers return [`ApiError`], a transparent newtype; `?` converts any `AppError`.

use anticloud_core::error::AppError;
use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

/// Handler-facing error: wraps [`AppError`] and renders `{ code, message }`.
#[derive(Debug)]
pub struct ApiError(pub AppError);

/// Result alias for handlers.
pub type ApiResult<T> = Result<T, ApiError>;

impl From<AppError> for ApiError {
    fn from(err: AppError) -> Self {
        Self(err)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let err = self.0;
        if err.status() >= 500 {
            tracing::error!(error = ?err.source_error(), code = ?err.code(), "request failed");
        }
        let status = StatusCode::from_u16(err.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        (status, Json(err.body())).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;

    #[tokio::test]
    async fn renders_code_and_message_only() {
        let response = ApiError(AppError::not_found("File not found")).into_response();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "code": "NOT_FOUND", "message": "File not found" })
        );
    }
}
