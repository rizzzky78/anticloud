//! Client for the Next.js internal auth bridge (R2.2).
//!
//! Three operations need Better-Auth internals that Rust must not re-implement (D1), so they
//! stay in Next.js behind `/api/internal/auth/*`, protected by
//! `Authorization: Bearer <INTERNAL_API_SECRET>`. A bridge failure fails the calling request:
//! a role change that cannot refresh sessions must not leave stale authorization behind.

use std::time::Duration;

use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use url::Url;

use crate::config::Config;
use crate::error::{AppError, AppResult};

/// Per-attempt deadline.
const TIMEOUT: Duration = Duration::from_secs(5);
/// Extra attempts after a connection failure (never after the request reached Next.js).
const CONNECT_RETRIES: u32 = 2;
/// Pause between connection attempts.
const RETRY_DELAY: Duration = Duration::from_millis(200);

/// Bridge client, built once per process (the HTTP connection pool is reused).
pub struct AuthBridge {
    client: reqwest::Client,
    base: Url,
    secret: SecretString,
}

impl std::fmt::Debug for AuthBridge {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthBridge")
            .field("base", &self.base.as_str())
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct HashResponse {
    hash: String,
}

#[derive(Deserialize)]
struct ErrorBody {
    message: String,
}

impl AuthBridge {
    /// Client for `base` (`WEB_INTERNAL_URL`) with the shared bearer secret.
    pub fn new(base: Url, secret: SecretString) -> AppResult<Self> {
        let client = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .build()
            .map_err(AppError::internal)?;
        Ok(Self { client, base, secret })
    }

    /// Client configured from `WEB_INTERNAL_URL` and `INTERNAL_API_SECRET`.
    pub fn from_config(config: &Config) -> AppResult<Self> {
        Self::new(
            config.web_internal_url.clone(),
            config.internal_api_secret.clone(),
        )
    }

    /// POST `body` to `/api/internal/auth/<op>`, retrying only when no connection was made.
    async fn post(&self, op: &str, body: &serde_json::Value) -> AppResult<reqwest::Response> {
        let url = self
            .base
            .join(&format!("/api/internal/auth/{op}"))
            .map_err(AppError::internal)?;
        let mut attempt = 0;
        let response = loop {
            let sent = self
                .client
                .post(url.clone())
                .bearer_auth(self.secret.expose_secret())
                .json(body)
                .send()
                .await;
            match sent {
                Err(err) if err.is_connect() && attempt < CONNECT_RETRIES => {
                    attempt += 1;
                    tracing::warn!(op, attempt, error = %err, "auth bridge unreachable, retrying");
                    tokio::time::sleep(RETRY_DELAY).await;
                }
                Err(err) => {
                    return Err(AppError::internal(
                        anyhow::Error::new(err).context(format!("auth bridge {op} failed")),
                    ));
                }
                Ok(response) => break response,
            }
        };
        let status = response.status();
        if status.is_success() {
            return Ok(response);
        }
        if status == reqwest::StatusCode::BAD_REQUEST
            && let Ok(body) = response.json::<ErrorBody>().await
        {
            return Err(AppError::bad_request(body.message));
        }
        Err(AppError::internal(anyhow::anyhow!(
            "auth bridge {op} answered {status}"
        )))
    }

    /// Hash a password in Better-Auth's own scrypt format (admin create user, reset password).
    /// A password outside Better-Auth's length policy is a `BAD_REQUEST` with its message.
    pub async fn hash_password(&self, password: &SecretString) -> AppResult<String> {
        let body = serde_json::json!({ "password": password.expose_secret() });
        let response = self.post("hash-password", &body).await?;
        let parsed: HashResponse = response.json().await.map_err(AppError::internal)?;
        Ok(parsed.hash)
    }

    /// Re-snapshot the user into every live session after a role or profile change.
    pub async fn refresh_sessions(&self, user_id: &str) -> AppResult<()> {
        self.post("refresh-sessions", &serde_json::json!({ "userId": user_id }))
            .await
            .map(drop)
    }

    /// Sign the user out everywhere (disable, delete, sign out all devices).
    pub async fn revoke_sessions(&self, user_id: &str) -> AppResult<()> {
        self.post("revoke-sessions", &serde_json::json!({ "userId": user_id }))
            .await
            .map(drop)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    use super::*;
    use crate::error::AppErrorCode;

    const SECRET: &str = "test-internal-secret-0123456789abcdef";

    /// One-request HTTP server; returns its base URL and the raw request it received.
    async fn fake_next(status: &'static str, body: &'static str) -> (Url, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let handle = tokio::spawn(async move {
            let (sock, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(sock);
            let mut request = String::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).await.unwrap();
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = v.trim().parse().unwrap();
                }
                request.push_str(&line);
                if line == "\r\n" {
                    break;
                }
            }
            let mut payload = vec![0u8; length];
            reader.read_exact(&mut payload).await.unwrap();
            let response = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            reader.get_mut().write_all(response.as_bytes()).await.unwrap();
            request + &String::from_utf8(payload).unwrap()
        });
        (base, handle)
    }

    fn bridge(base: Url) -> AuthBridge {
        AuthBridge::new(base, SecretString::from(SECRET.to_owned())).unwrap()
    }

    #[tokio::test]
    async fn hash_password_follows_the_w1c_contract() {
        let (base, server) = fake_next("200 OK", r#"{"hash":"salt:key"}"#).await;
        let hash = bridge(base)
            .hash_password(&SecretString::from("correct horse battery".to_owned()))
            .await
            .unwrap();
        assert_eq!(hash, "salt:key");
        let request = server.await.unwrap();
        assert!(
            request.starts_with("POST /api/internal/auth/hash-password HTTP/1.1\r\n"),
            "{request}"
        );
        assert!(
            request
                .to_ascii_lowercase()
                .contains(&format!("authorization: bearer {SECRET}\r\n"))
        );
        assert!(
            request.ends_with(r#"{"password":"correct horse battery"}"#),
            "{request}"
        );
    }

    #[tokio::test]
    async fn session_operations_accept_204() {
        let (base, server) = fake_next("204 No Content", "").await;
        bridge(base).refresh_sessions("user-1").await.unwrap();
        let request = server.await.unwrap();
        assert!(request.starts_with("POST /api/internal/auth/refresh-sessions "));
        assert!(request.ends_with(r#"{"userId":"user-1"}"#));

        let (base, server) = fake_next("204 No Content", "").await;
        bridge(base).revoke_sessions("user-1").await.unwrap();
        assert!(
            server
                .await
                .unwrap()
                .starts_with("POST /api/internal/auth/revoke-sessions ")
        );
    }

    #[tokio::test]
    async fn bridge_errors_fail_the_caller() {
        let (base, _server) = fake_next(
            "400 Bad Request",
            r#"{"code":"BAD_REQUEST","message":"Password is too short"}"#,
        )
        .await;
        let err = bridge(base)
            .hash_password(&SecretString::from("x".to_owned()))
            .await
            .unwrap_err();
        assert_eq!(err.code(), AppErrorCode::BadRequest);
        assert_eq!(err.message(), "Password is too short");

        let (base, _server) =
            fake_next("404 Not Found", r#"{"code":"NOT_FOUND","message":"Not found"}"#).await;
        let err = bridge(base).revoke_sessions("u").await.unwrap_err();
        assert_eq!(err.code(), AppErrorCode::Internal);
    }

    #[tokio::test]
    async fn unreachable_bridge_is_internal_after_retries() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        drop(listener);
        let started = std::time::Instant::now();
        let err = bridge(base).refresh_sessions("u").await.unwrap_err();
        assert_eq!(err.code(), AppErrorCode::Internal);
        assert!(started.elapsed() >= RETRY_DELAY * CONNECT_RETRIES);
    }
}
