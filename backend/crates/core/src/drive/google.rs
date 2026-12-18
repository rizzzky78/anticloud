//! Google OAuth tokens and the Drive v3 REST client (R11.4; `accessTokenFor` and the SDK calls
//! of `lib/google-drive.ts`, plus Better-Auth's `getAccessToken` refresh).
//!
//! Better-Auth owns linking and stores the tokens encrypted (`RUST_MIGRATION.md` §6). Rust
//! reads them, refreshes an expired access token at Google's token endpoint and writes the new
//! one back in the same format, so both stacks keep sharing the `account` row. Endpoint bases
//! come from config only (`GOOGLE_OAUTH_URL`, `GOOGLE_API_URL`): no URL a user controls is ever
//! fetched, and an upload session must stay on the configured API origin.

use std::time::Duration;

use chrono::Utc;
use reqwest::header::{CONTENT_LENGTH, CONTENT_TYPE, LOCATION};
use reqwest::{Method, RequestBuilder, Response};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::json;
use tokio_util::io::ReaderStream;
use url::Url;

use crate::crypto::better_auth;
use crate::ctx::Ctx;
use crate::error::{AppError, AppResult};
use crate::model::Timestamp;
use crate::storage::ByteStream;

/// OAuth scope of the integration: only files this app creates (`DRIVE_SCOPE`).
pub const DRIVE_SCOPE: &str = "https://www.googleapis.com/auth/drive.file";
/// Top-level folder in the user's My Drive that holds every mirrored file.
pub const ROOT_FOLDER_NAME: &str = "Anticloud";
const FOLDER_MIME: &str = "application/vnd.google-apps.folder";
/// Deadline of one metadata request (`REQUEST_TIMEOUT_MS`). Uploads use it as an idle timeout.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Better-Auth refreshes an access token that expires within the next 5 seconds.
const REFRESH_MARGIN: chrono::TimeDelta = chrono::TimeDelta::seconds(5);
const NOT_CONNECTED: &str = "Google Drive is not connected. Reconnect it in Settings.";
const SCOPE_MISSING: &str = "Google Drive access was not granted. Reconnect it in Settings.";
const NO_TOKEN: &str = "Could not obtain a Google access token. Reconnect Google Drive if this persists.";
/// Fields read back for every Drive file.
const FILE_FIELDS: &str = "id,name,parents,trashed,webViewLink";
const FORM_TYPE: &str = "application/x-www-form-urlencoded";

/// Why a Drive operation failed.
#[derive(Debug, thiserror::Error)]
pub enum DriveError {
    /// The user must reconnect Google Drive; retrying cannot help (`DriveAuthError`).
    #[error("{0}")]
    Reconnect(&'static str),
    /// No usable access token right now (refresh failed, Google unreachable); retryable.
    #[error("{0}")]
    Token(&'static str),
    /// Google answered with an error status.
    #[error("{message} (HTTP {status})")]
    Status {
        /// HTTP status code.
        status: u16,
        /// Google's error message.
        message: String,
    },
    /// Transport, storage or database failure; retryable.
    #[error(transparent)]
    Internal(#[from] AppError),
}

impl DriveError {
    /// Google answered `404` (the Drive file or permission is gone).
    #[must_use]
    pub fn is_not_found(&self) -> bool {
        matches!(self, Self::Status { status: 404, .. })
    }

    fn internal(err: impl Into<anyhow::Error>) -> Self {
        Self::Internal(AppError::internal(err))
    }
}

impl From<sqlx::Error> for DriveError {
    fn from(err: sqlx::Error) -> Self {
        Self::Internal(err.into())
    }
}

impl From<reqwest::Error> for DriveError {
    fn from(err: reqwest::Error) -> Self {
        Self::internal(err)
    }
}

/// Whether a stored Better-Auth `account.scope` (comma or space separated) grants Drive access
/// (`hasDriveScope`).
#[must_use]
pub fn has_drive_scope(scope: Option<&str>) -> bool {
    scope.is_some_and(|s| {
        s.split(|c: char| c.is_whitespace() || c == ',')
            .any(|part| part == DRIVE_SCOPE)
    })
}

/// The user's linked Google account (`getDriveConnection`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriveConnection {
    /// Google's account id (`account.accountId`).
    pub account_id: String,
    /// The scopes Google granted, as stored by Better-Auth.
    pub scope: Option<String>,
}

impl DriveConnection {
    /// The grant includes the Drive scope (the user did not untick it on the consent screen).
    #[must_use]
    pub fn has_drive_scope(&self) -> bool {
        has_drive_scope(self.scope.as_deref())
    }
}

/// The user's linked Google account; `None` when there is none or Drive is disabled.
pub async fn connection(ctx: &Ctx, user_id: &str) -> AppResult<Option<DriveConnection>> {
    if !ctx.config.google_drive_enabled() {
        return Ok(None);
    }
    Ok(sqlx::query_as!(
        DriveConnection,
        r#"SELECT "accountId" AS account_id, scope FROM account
        WHERE "userId" = $1 AND "providerId" = 'google' LIMIT 1"#,
        user_id
    )
    .fetch_optional(&ctx.db)
    .await?)
}

/// The stored token columns of a Google account row.
struct StoredTokens {
    id: String,
    access_token: Option<String>,
    refresh_token: Option<String>,
    access_token_expires_at: Option<Timestamp>,
    scope: Option<String>,
}

/// Google's token endpoint response.
#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: Option<i64>,
    refresh_token: Option<String>,
}

/// A usable access token for the user's Google account (`accessTokenFor`). Refreshes it like
/// Better-Auth's `getAccessToken` when it expires within 5 seconds, then stores the new token
/// encrypted (and the new refresh token, when Google rotates it).
async fn access_token(ctx: &Ctx, http: &reqwest::Client, user_id: &str) -> Result<SecretString, DriveError> {
    let row = sqlx::query_as!(
        StoredTokens,
        r#"SELECT id, "accessToken" AS access_token, "refreshToken" AS refresh_token,
            "accessTokenExpiresAt" AS access_token_expires_at, scope
        FROM account WHERE "userId" = $1 AND "providerId" = 'google' LIMIT 1"#,
        user_id
    )
    .fetch_optional(&ctx.db)
    .await?
    .ok_or(DriveError::Reconnect(NOT_CONNECTED))?;
    if !has_drive_scope(row.scope.as_deref()) {
        return Err(DriveError::Reconnect(SCOPE_MISSING));
    }
    let secret = &ctx.config.better_auth_secret;
    let expired = row
        .access_token_expires_at
        .is_some_and(|at| at - Utc::now().naive_utc() < REFRESH_MARGIN);
    if expired && let Some(stored) = row.refresh_token.as_deref() {
        let refresh_token =
            better_auth::decrypt_oauth_token(secret, stored).map_err(|_| DriveError::Token(NO_TOKEN))?;
        return refresh(ctx, http, &row.id, &refresh_token).await;
    }
    row.access_token
        .as_deref()
        .and_then(|stored| better_auth::decrypt_oauth_token(secret, stored).ok())
        .map(SecretString::from)
        .ok_or(DriveError::Token(NO_TOKEN))
}

/// Exchange the refresh token at `<GOOGLE_OAUTH_URL>/token` and store the result.
async fn refresh(
    ctx: &Ctx,
    http: &reqwest::Client,
    account_row_id: &str,
    refresh_token: &str,
) -> Result<SecretString, DriveError> {
    let config = &ctx.config;
    let (Some(client_id), Some(client_secret)) = (&config.google_client_id, &config.google_client_secret)
    else {
        return Err(DriveError::Token(NO_TOKEN));
    };
    let url = config
        .google_oauth_url
        .join("token")
        .map_err(DriveError::internal)?;
    let form = form(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", client_id),
        ("client_secret", client_secret.expose_secret()),
    ]);
    let sent = http
        .post(url)
        .timeout(REQUEST_TIMEOUT)
        .header(CONTENT_TYPE, FORM_TYPE)
        .body(form)
        .send()
        .await;
    let tokens: TokenResponse = match sent {
        Ok(response) if response.status().is_success() => {
            response.json().await.map_err(|_| DriveError::Token(NO_TOKEN))?
        }
        Ok(response) => {
            tracing::warn!(
                status = response.status().as_u16(),
                "google token refresh rejected"
            );
            return Err(DriveError::Token(NO_TOKEN));
        }
        Err(err) => {
            tracing::warn!(error = %err, "google token refresh failed");
            return Err(DriveError::Token(NO_TOKEN));
        }
    };
    let secret = &config.better_auth_secret;
    let access = better_auth::encrypt(secret, &tokens.access_token).map_err(DriveError::internal)?;
    let rotated = tokens
        .refresh_token
        .as_deref()
        .map(|token| better_auth::encrypt(secret, token))
        .transpose()
        .map_err(DriveError::internal)?;
    let now = Utc::now().naive_utc();
    let expires_at = tokens
        .expires_in
        .map(|seconds| now + chrono::TimeDelta::seconds(seconds));
    sqlx::query!(
        r#"UPDATE account SET "accessToken" = $2,
            "accessTokenExpiresAt" = COALESCE($3, "accessTokenExpiresAt"),
            "refreshToken" = COALESCE($4, "refreshToken"), "updatedAt" = $5
        WHERE id = $1"#,
        account_row_id,
        access,
        expires_at,
        rotated,
        now,
    )
    .execute(&ctx.db)
    .await?;
    Ok(SecretString::from(tokens.access_token))
}

/// `application/x-www-form-urlencoded` body (reqwest's `form` feature is not enabled).
fn form(pairs: &[(&str, &str)]) -> String {
    url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish()
}

/// One process-local HTTP client for Google: no redirects (the bases are fixed), bounded
/// connect and idle time.
fn http_client() -> Result<reqwest::Client, DriveError> {
    Ok(reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()?)
}

/// Revoke the user's Google grant at `<GOOGLE_OAUTH_URL>/revoke` (`revokeGoogleGrant`). Best
/// effort: an already revoked grant or an unreachable Google never blocks the disconnect.
pub async fn revoke_grant(ctx: &Ctx, user_id: &str) {
    let revoked: Result<(), DriveError> = async {
        let http = http_client()?;
        let token = access_token(ctx, &http, user_id).await?;
        let url = ctx
            .config
            .google_oauth_url
            .join("revoke")
            .map_err(DriveError::internal)?;
        http.post(url)
            .timeout(REQUEST_TIMEOUT)
            .header(CONTENT_TYPE, FORM_TYPE)
            .body(form(&[("token", token.expose_secret())]))
            .send()
            .await?;
        Ok(())
    }
    .await;
    if let Err(err) = revoked {
        tracing::debug!(error = %err, "google grant not revoked");
    }
}

/// A Drive file as the sync reads it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriveFile {
    /// Drive file id.
    pub id: String,
    /// File name in Drive.
    #[serde(default)]
    pub name: Option<String>,
    /// Parent folder ids.
    #[serde(default)]
    pub parents: Vec<String>,
    /// In the Drive trash.
    #[serde(default)]
    pub trashed: bool,
    /// Link that opens the file in Drive.
    #[serde(default)]
    pub web_view_link: Option<String>,
}

#[derive(Deserialize)]
struct IdOnly {
    id: String,
}

#[derive(Deserialize)]
struct FileList {
    #[serde(default)]
    files: Vec<IdOnly>,
}

/// Content to upload, streamed from storage.
pub struct Upload<'a> {
    /// `Content-Type` Drive stores.
    pub mime_type: &'a str,
    /// Exact byte length of `body`.
    pub size: u64,
    /// The object's bytes.
    pub body: ByteStream,
}

/// A metadata change of one Drive file (`files.update` without media).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MetadataPatch<'a> {
    /// New name.
    pub name: Option<&'a str>,
    /// New trash state.
    pub trashed: Option<bool>,
    /// Move: the new parent folder.
    pub add_parent: Option<&'a str>,
    /// Move: the parents to leave, comma separated.
    pub remove_parents: Option<String>,
}

/// Drive v3 REST client acting as one user.
pub struct DriveClient {
    http: reqwest::Client,
    api: Url,
    token: SecretString,
}

impl std::fmt::Debug for DriveClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DriveClient")
            .field("api", &self.api.as_str())
            .finish_non_exhaustive()
    }
}

impl DriveClient {
    /// A client with a fresh access token for `user_id`.
    // ponytail: one reqwest client per job or request; share one through `Ctx` if Drive traffic
    // ever makes the TLS setup show up in profiles.
    pub async fn for_user(ctx: &Ctx, user_id: &str) -> Result<Self, DriveError> {
        let http = http_client()?;
        let token = access_token(ctx, &http, user_id).await?;
        Ok(Self {
            http,
            api: ctx.config.google_api_url.clone(),
            token,
        })
    }

    /// A request to `<GOOGLE_API_URL>/<segments…>?<query>` with the user's bearer token.
    fn request(
        &self,
        method: Method,
        segments: &[&str],
        query: &[(&str, &str)],
    ) -> Result<RequestBuilder, DriveError> {
        let mut url = self.api.clone();
        url.path_segments_mut()
            .map_err(|()| DriveError::internal(anyhow::anyhow!("GOOGLE_API_URL cannot be a base")))?
            .pop_if_empty()
            .extend(segments);
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        Ok(self
            .http
            .request(method, url)
            .bearer_auth(self.token.expose_secret()))
    }

    /// Metadata of a Drive file; `None` when it is gone (`files.get`).
    pub async fn get_file(&self, drive_file_id: &str) -> Result<Option<DriveFile>, DriveError> {
        let request = self.request(
            Method::GET,
            &["drive", "v3", "files", drive_file_id],
            &[("fields", FILE_FIELDS)],
        )?;
        match send(request.timeout(REQUEST_TIMEOUT)).await {
            Ok(response) => Ok(Some(json(response).await?)),
            Err(err) if err.is_not_found() => Ok(None),
            Err(err) => Err(err),
        }
    }

    /// Drive folder id mirroring an app folder path (`/a/b` → `Anticloud/a/b`), created on the
    /// way as needed (`ensureFolderPath`).
    pub async fn ensure_folder_path(&self, folder_path: &str) -> Result<String, DriveError> {
        let mut parent = self.find_or_create_folder(ROOT_FOLDER_NAME, "root").await?;
        for segment in folder_path.split('/').filter(|s| !s.is_empty()) {
            parent = self.find_or_create_folder(segment, &parent).await?;
        }
        Ok(parent)
    }

    async fn find_or_create_folder(&self, name: &str, parent_id: &str) -> Result<String, DriveError> {
        let q = format!(
            "name = {} and mimeType = '{FOLDER_MIME}' and {} in parents and trashed = false",
            quote(name),
            quote(parent_id)
        );
        let list = self.request(
            Method::GET,
            &["drive", "v3", "files"],
            &[
                ("q", &q),
                ("fields", "files(id)"),
                ("pageSize", "1"),
                ("spaces", "drive"),
            ],
        )?;
        let found: FileList = json(send(list.timeout(REQUEST_TIMEOUT)).await?).await?;
        if let Some(existing) = found.files.into_iter().next() {
            return Ok(existing.id);
        }
        let create = self
            .request(Method::POST, &["drive", "v3", "files"], &[("fields", "id")])?
            .timeout(REQUEST_TIMEOUT)
            .json(&json!({ "name": name, "mimeType": FOLDER_MIME, "parents": [parent_id] }));
        let created: IdOnly = json(send(create).await?).await?;
        Ok(created.id)
    }

    /// Create a Drive file with its content in `parent_id` (`files.create`, resumable upload).
    pub async fn create_with_content(
        &self,
        name: &str,
        parent_id: &str,
        content: Upload<'_>,
    ) -> Result<DriveFile, DriveError> {
        let start = self
            .request(
                Method::POST,
                &["upload", "drive", "v3", "files"],
                &[("uploadType", "resumable"), ("fields", FILE_FIELDS)],
            )?
            .json(&json!({ "name": name, "parents": [parent_id] }));
        self.upload(start, content).await
    }

    /// Upload new content as a new revision of a Drive file (`files.update` with media).
    pub async fn update_content(&self, drive_file_id: &str, content: Upload<'_>) -> Result<(), DriveError> {
        let start = self
            .request(
                Method::PATCH,
                &["upload", "drive", "v3", "files", drive_file_id],
                &[("uploadType", "resumable"), ("fields", "id")],
            )?
            .json(&json!({}));
        self.upload(start, content).await.map(drop)
    }

    /// Open a resumable session, then stream the whole body to it in one `PUT`.
    // ponytail: one PUT per session, no mid-upload resume; a broken transfer is retried by the
    // job from the start. Chunk with `Content-Range` if very large files keep failing.
    async fn upload(&self, start: RequestBuilder, content: Upload<'_>) -> Result<DriveFile, DriveError> {
        let session = send(
            start
                .timeout(REQUEST_TIMEOUT)
                .header("X-Upload-Content-Type", content.mime_type)
                .header("X-Upload-Content-Length", content.size),
        )
        .await?;
        let location = session
            .headers()
            .get(LOCATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| Url::parse(v).ok())
            .ok_or_else(|| DriveError::internal(anyhow::anyhow!("Drive returned no upload session")))?;
        if location.origin() != self.api.origin() {
            return Err(DriveError::internal(anyhow::anyhow!(
                "Drive upload session is on an unexpected origin"
            )));
        }
        let body = reqwest::Body::wrap_stream(ReaderStream::new(content.body.into_async_read()));
        let put = self
            .http
            .put(location)
            .bearer_auth(self.token.expose_secret())
            .header(CONTENT_TYPE, content.mime_type)
            .header(CONTENT_LENGTH, content.size)
            .body(body);
        json(send(put).await?).await
    }

    /// Rename, move or (un)trash a Drive file in one `files.update`.
    pub async fn update_metadata(
        &self,
        drive_file_id: &str,
        patch: &MetadataPatch<'_>,
    ) -> Result<(), DriveError> {
        let mut query = vec![("fields", "id")];
        if let Some(parent) = patch.add_parent {
            query.push(("addParents", parent));
        }
        if let Some(parents) = patch.remove_parents.as_deref() {
            query.push(("removeParents", parents));
        }
        let mut body = serde_json::Map::new();
        if let Some(name) = patch.name {
            body.insert("name".into(), name.into());
        }
        if let Some(trashed) = patch.trashed {
            body.insert("trashed".into(), trashed.into());
        }
        let request = self
            .request(Method::PATCH, &["drive", "v3", "files", drive_file_id], &query)?
            .timeout(REQUEST_TIMEOUT)
            .json(&body);
        send(request).await.map(drop)
    }

    /// Anyone with the link may read (`permissions.create`; Drive reuses the single
    /// `anyoneWithLink` permission, so this is idempotent).
    pub async fn share_with_link(&self, drive_file_id: &str) -> Result<(), DriveError> {
        let request = self
            .request(
                Method::POST,
                &["drive", "v3", "files", drive_file_id, "permissions"],
                &[("fields", "id")],
            )?
            .timeout(REQUEST_TIMEOUT)
            .json(&json!({ "role": "reader", "type": "anyone" }));
        send(request).await.map(drop)
    }

    /// Remove link sharing (`permissions.delete anyoneWithLink`); already private is fine.
    pub async fn unshare_link(&self, drive_file_id: &str) -> Result<(), DriveError> {
        let request = self.request(
            Method::DELETE,
            &[
                "drive",
                "v3",
                "files",
                drive_file_id,
                "permissions",
                "anyoneWithLink",
            ],
            &[],
        )?;
        ignore_not_found(send(request.timeout(REQUEST_TIMEOUT)).await)
    }

    /// Delete a Drive file (`files.delete`); already gone is fine.
    pub async fn delete_file(&self, drive_file_id: &str) -> Result<(), DriveError> {
        let request = self.request(Method::DELETE, &["drive", "v3", "files", drive_file_id], &[])?;
        ignore_not_found(send(request.timeout(REQUEST_TIMEOUT)).await)
    }
}

/// Send and turn a non-2xx answer into [`DriveError::Status`] with Google's message.
async fn send(request: RequestBuilder) -> Result<Response, DriveError> {
    let response = request.send().await?;
    if response.status().is_success() {
        return Ok(response);
    }
    let status = response.status().as_u16();
    let message = response
        .json::<serde_json::Value>()
        .await
        .ok()
        .and_then(|body| body["error"]["message"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "Google Drive request failed".to_owned());
    Err(DriveError::Status { status, message })
}

async fn json<T: DeserializeOwned>(response: Response) -> Result<T, DriveError> {
    Ok(response.json().await?)
}

fn ignore_not_found(result: Result<Response, DriveError>) -> Result<(), DriveError> {
    match result {
        Ok(_) => Ok(()),
        Err(err) if err.is_not_found() => Ok(()),
        Err(err) => Err(err),
    }
}

/// Quote a value as a Drive search string literal (`q`).
fn quote(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "\\'"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_scope_is_found_in_comma_or_space_separated_lists() {
        assert!(has_drive_scope(Some(DRIVE_SCOPE)));
        assert!(has_drive_scope(Some(&format!("openid,{DRIVE_SCOPE}"))));
        assert!(has_drive_scope(Some(&format!("email {DRIVE_SCOPE} profile"))));
        assert!(!has_drive_scope(Some("openid email")));
        assert!(!has_drive_scope(Some(&format!("{DRIVE_SCOPE}.readonly"))));
        assert!(!has_drive_scope(None));
    }

    #[test]
    fn search_literals_escape_quotes_and_backslashes() {
        assert_eq!(quote("plain"), "'plain'");
        assert_eq!(quote(r"it's a\b"), r"'it\'s a\\b'");
    }

    #[test]
    fn errors_render_like_the_ts_messages() {
        let err = DriveError::Status {
            status: 403,
            message: "Rate limit".into(),
        };
        assert_eq!(err.to_string(), "Rate limit (HTTP 403)");
        assert!(!err.is_not_found());
        assert_eq!(DriveError::Reconnect(NOT_CONNECTED).to_string(), NOT_CONNECTED);
    }
}
