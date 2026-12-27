//! `DRIVE_SYNC` jobs (R11.4; port of `runDriveJob`, `syncFile` and `deleteDriveFile` in
//! `lib/google-drive.ts`).
//!
//! A sync makes the Drive copy of one linked file match the file as it is now: content, name,
//! folder, trash state and sharing. It is idempotent, so retries and duplicates are harmless.
//! Auth problems (no linked account, Drive scope not granted) need the user, so they complete
//! the job with an error result instead of burning attempts; everything else fails the attempt
//! and goes through the job retry (`429`/`5xx` backoff included).

use anticloud_core::access::{AccessUser, access_for};
use anticloud_core::ctx::Ctx;
use anticloud_core::drive::google::{MetadataPatch, Upload};
use anticloud_core::drive::{DriveClient, DriveError, DriveJob};
use anticloud_core::model::{DriveSharing, Role, ScanStatus, Timestamp};
use anticloud_core::scan::{ScanPolicy, ScannedContent, scan_block};
use chrono::Utc;
use serde_json::{Value, json};

/// `lastError` of a link whose content may not leave the app.
const BLOCKED_MESSAGE: &str =
    "Not copied to Drive: the virus scan blocks this file, or its owner can no longer open it";
/// Longest `lastError` kept on a link.
const MAX_ERROR_CHARS: usize = 500;

/// Run one Drive job. A server without the integration completes it as a no-op.
pub async fn run(ctx: &Ctx, job: DriveJob) -> anyhow::Result<Value> {
    if !ctx.config.google_drive_enabled() {
        return Ok(json!({ "skipped": "Google Drive integration disabled" }));
    }
    match job {
        DriveJob::Sync { file_id } => sync_file(ctx, &file_id).await,
        DriveJob::Delete {
            user_id,
            drive_file_id,
        } => delete_copy(ctx, &user_id, &drive_file_id).await,
    }
}

/// Remove a Drive copy; `404` counts as done. Without a grant the copy stays in the user's
/// Drive and there is nothing to retry.
async fn delete_copy(ctx: &Ctx, user_id: &str, drive_file_id: &str) -> anyhow::Result<Value> {
    let client = match DriveClient::for_user(ctx, user_id).await {
        Ok(client) => client,
        Err(DriveError::Reconnect(message)) => return Ok(json!({ "skipped": message })),
        Err(err) => return Err(err.into()),
    };
    client.delete_file(drive_file_id).await?;
    Ok(json!({ "deleted": drive_file_id }))
}

/// A link and the current state of its file.
struct Linked {
    link_id: String,
    user_id: String,
    drive_file_id: Option<String>,
    sharing: DriveSharing,
    synced_object_key: Option<String>,
    display_name: String,
    folder_path: String,
    mime_type: String,
    object_key: String,
    deleted_at: Option<Timestamp>,
    scan_status: Option<ScanStatus>,
    uploader_id: Option<String>,
    linker_role: Role,
    linker_active: bool,
}

/// What a successful reconcile leaves on the link.
struct Synced {
    /// `None` clears the copy (trashed before it was ever pushed).
    drive_file_id: Option<String>,
    web_view_link: Option<String>,
    /// Storage key of the content now in Drive.
    object_key: Option<String>,
}

/// Reconcile one file and record the outcome on its link.
async fn sync_file(ctx: &Ctx, file_id: &str) -> anyhow::Result<Value> {
    let linked = sqlx::query_as!(
        Linked,
        r#"SELECT l.id AS link_id, l."userId" AS user_id, l."driveFileId" AS drive_file_id,
            l.sharing AS "sharing: DriveSharing", l."syncedObjectKey" AS synced_object_key,
            f."displayName" AS display_name, f."folderPath" AS folder_path, f."mimeType" AS mime_type,
            f."objectKey" AS object_key, f."deletedAt" AS deleted_at,
            f."scanStatus" AS "scan_status: ScanStatus",
            COALESCE(f."contentUploadedById", f."ownerId") AS uploader_id,
            u.role AS "linker_role: Role",
            (f."ownerId" IS NOT DISTINCT FROM l."userId" AND u."disabledAt" IS NULL) AS "linker_active!"
        FROM drive_link l JOIN file f ON f.id = l."fileId" JOIN "user" u ON u.id = l."userId"
        WHERE l."fileId" = $1"#,
        file_id
    )
    .fetch_optional(&ctx.db)
    .await?;
    let Some(linked) = linked else {
        return Ok(json!({ "skipped": "not linked" }));
    };
    match reconcile(ctx, file_id, &linked).await {
        Ok(Some(synced)) => {
            sqlx::query!(
                r#"UPDATE drive_link SET "driveFileId" = $2, "webViewLink" = $3, "syncedObjectKey" = $4,
                    status = 'SYNCED', "lastError" = NULL, "syncedAt" = $5, "updatedAt" = $5
                WHERE id = $1"#,
                linked.link_id,
                synced.drive_file_id,
                synced.web_view_link,
                synced.object_key,
                Utc::now().naive_utc(),
            )
            .execute(&ctx.db)
            .await?;
            Ok(match synced.drive_file_id {
                None => json!({ "fileId": file_id, "state": "trashed" }),
                Some(id) => json!({ "fileId": file_id, "driveFileId": id }),
            })
        }
        Ok(None) => {
            /* A pending scan queues this sync again when it ends; any other block does not. */
            if linked.scan_status != Some(ScanStatus::Pending) {
                sqlx::query!(
                    r#"UPDATE drive_link SET status = 'ERROR', "lastError" = $2, "updatedAt" = $3 WHERE id = $1"#,
                    linked.link_id,
                    BLOCKED_MESSAGE,
                    Utc::now().naive_utc(),
                )
                .execute(&ctx.db)
                .await?;
            }
            Ok(json!({ "fileId": file_id, "skipped": "content blocked" }))
        }
        Err(err) => {
            let message: String = err.to_string().chars().take(MAX_ERROR_CHARS).collect();
            let recorded = sqlx::query!(
                r#"UPDATE drive_link SET status = 'ERROR', "lastError" = $2, "updatedAt" = $3 WHERE id = $1"#,
                linked.link_id,
                message,
                Utc::now().naive_utc(),
            )
            .execute(&ctx.db)
            .await;
            if let Err(db_err) = recorded {
                tracing::warn!(error = %db_err, file_id, "drive link error not recorded");
            }
            match err {
                DriveError::Reconnect(_) => Ok(json!({ "fileId": file_id, "error": message })),
                err => Err(err.into()),
            }
        }
    }
}

/// Whether the linking user is active, still owns the file and can open it.
async fn linker_can_read(ctx: &Ctx, file_id: &str, file: &Linked) -> Result<bool, DriveError> {
    let user = AccessUser {
        id: &file.user_id,
        role: file.linker_role,
    };
    Ok(file.linker_active
        && access_for(&ctx.db, &ctx.redis, Some(user), file_id)
            .await?
            .is_some())
}

/// Bring the Drive copy in line. `Ok(None)` = nothing could be pushed yet (blocked content
/// without a copy).
async fn reconcile(ctx: &Ctx, file_id: &str, file: &Linked) -> Result<Option<Synced>, DriveError> {
    // The scan guard: infected or not-yet-scanned content never reaches Drive, also in
    // non-strict mode. Metadata, trash state and sharing still sync; the content follows on a
    // later sync once the scan clears it, because `syncedObjectKey` is left as it was.
    let policy = ScanPolicy {
        enabled: ctx.config.clamav_enabled(),
        strict: true,
    };
    let content = ScannedContent {
        scan_status: file.scan_status,
        uploader_id: file.uploader_id.as_deref(),
    };
    // Nor does content its linker can no longer read: a disabled account, or an owner shut out by
    // an isolated folder. Making the copy private or trashing it still goes through.
    let content_blocked =
        !linker_can_read(ctx, file_id, file).await? || scan_block(policy, content, None).is_some();

    let client = DriveClient::for_user(ctx, &file.user_id).await?;
    let existing = match file.drive_file_id.as_deref() {
        Some(id) => client.get_file(id).await?,
        None => None,
    };
    // Never uploaded, or removed from Drive by the user: (re)create it, unless the file is in
    // the recycle bin; it is recreated on restore.
    if existing.is_none() && file.deleted_at.is_some() {
        return Ok(Some(Synced {
            drive_file_id: None,
            web_view_link: None,
            object_key: None,
        }));
    }
    if existing.is_none() && content_blocked {
        return Ok(None);
    }

    let parent_id = client.ensure_folder_path(&file.folder_path).await?;
    let mut synced_object_key = file.synced_object_key.clone();
    let meta = if let Some(meta) = existing {
        if synced_object_key.as_deref() != Some(file.object_key.as_str()) && !content_blocked {
            client.update_content(&meta.id, upload(ctx, file).await?).await?;
            synced_object_key = Some(file.object_key.clone());
        }
        meta
    } else {
        let created = client
            .create_with_content(&file.display_name, &parent_id, upload(ctx, file).await?)
            .await?;
        synced_object_key = Some(file.object_key.clone());
        created
    };

    // Name, folder and trash state in one metadata update.
    let trashed = file.deleted_at.is_some();
    let moved = !meta.parents.contains(&parent_id);
    let patch = MetadataPatch {
        name: (meta.name.as_deref() != Some(file.display_name.as_str()))
            .then_some(file.display_name.as_str()),
        trashed: (meta.trashed != trashed).then_some(trashed),
        add_parent: moved.then_some(parent_id.as_str()),
        remove_parents: (moved && !meta.parents.is_empty()).then(|| meta.parents.join(",")),
    };
    if patch != MetadataPatch::default() {
        client.update_metadata(&meta.id, &patch).await?;
    }
    match file.sharing {
        DriveSharing::Public => client.share_with_link(&meta.id).await?,
        DriveSharing::Private => client.unshare_link(&meta.id).await?,
    }
    Ok(Some(Synced {
        drive_file_id: Some(meta.id),
        web_view_link: meta.web_view_link,
        object_key: synced_object_key,
    }))
}

/// The file's current content, streamed from storage.
async fn upload<'a>(ctx: &Ctx, file: &'a Linked) -> Result<Upload<'a>, DriveError> {
    let size = ctx
        .storage
        .stat(&file.object_key)
        .await?
        .map(|stat| stat.size)
        .ok_or_else(|| anticloud_core::error::AppError::not_found("File content not found"))?;
    Ok(Upload {
        mime_type: &file.mime_type,
        size,
        body: ctx.storage.get_stream(&file.object_key, None).await?,
    })
}

#[cfg(test)]
mod tests {
    //! The sync against a mock Google (OAuth token endpoint + Drive v3 REST), on a real
    //! database and bucket. The live check against a Google test project is the user's step.

    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use anticloud_core::access::invalidate;
    use anticloud_core::crypto::better_auth;
    use anticloud_core::drive::google::DRIVE_SCOPE;
    use anticloud_core::ids::new_cuid;
    use anticloud_core::model::Visibility;
    use axum::body::Bytes;
    use axum::extract::State;
    use axum::http::{HeaderMap, Method, StatusCode, Uri, header};
    use axum::response::{IntoResponse, Response};
    use serde_json::Value;
    use sqlx::PgPool;

    use super::*;
    use crate::test_support::{NewFile, drop_bucket, insert_file, insert_user, put, test_ctx};

    const TOKEN: &str = "fresh-token";

    #[derive(Debug, Clone, Default)]
    struct FakeFile {
        name: String,
        parents: Vec<String>,
        folder: bool,
        trashed: bool,
        public: bool,
        content: Vec<u8>,
        mime: String,
    }

    /// In-memory Google: files by id, upload sessions and call counters.
    #[derive(Debug, Default)]
    struct Fake {
        base: String,
        files: HashMap<String, FakeFile>,
        sessions: HashMap<String, (Option<String>, Value)>,
        next: u32,
        uploads: u32,
        tokens_issued: u32,
    }

    type Shared = Arc<Mutex<Fake>>;

    impl Fake {
        fn id(&mut self) -> String {
            self.next += 1;
            format!("d{}", self.next)
        }

        fn view(id: &str, f: &FakeFile) -> Value {
            json!({ "id": id, "name": f.name, "parents": f.parents, "trashed": f.trashed,
                "webViewLink": format!("https://drive.test/{id}") })
        }

        fn file_named(&self, name: &str) -> Option<(&String, &FakeFile)> {
            self.files.iter().find(|(_, f)| !f.folder && f.name == name)
        }

        fn folder_chain<'a>(&'a self, mut id: &'a str) -> Vec<String> {
            let mut chain = Vec::new();
            while let Some(f) = self.files.get(id) {
                chain.push(f.name.clone());
                id = f.parents.first().map_or("root", String::as_str);
            }
            chain.reverse();
            chain
        }
    }

    fn query(uri: &Uri) -> HashMap<String, String> {
        url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
            .into_owned()
            .collect()
    }

    fn status(code: StatusCode) -> Response {
        (code, axum::Json(json!({ "error": { "message": "nope" } }))).into_response()
    }

    /// One fallback handler that routes by method and path, like the real endpoints.
    #[allow(clippy::too_many_lines, reason = "one routing table of the fake")]
    async fn google(
        State(fake): State<Shared>,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> Response {
        let mut fake = fake.lock().unwrap();
        let q = query(&uri);
        let segments: Vec<&str> = uri.path().trim_start_matches('/').split('/').collect();
        if segments == ["token"] {
            let form: HashMap<String, String> = url::form_urlencoded::parse(&body).into_owned().collect();
            if form.get("refresh_token").map(String::as_str) != Some("refresh-1")
                || form.get("client_secret").map(String::as_str) != Some("csecret")
            {
                return status(StatusCode::BAD_REQUEST);
            }
            fake.tokens_issued += 1;
            return axum::Json(json!({ "access_token": TOKEN, "expires_in": 3600, "token_type": "Bearer" }))
                .into_response();
        }
        let bearer = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
        if bearer != Some(&format!("Bearer {TOKEN}")) {
            return status(StatusCode::UNAUTHORIZED);
        }
        let json_body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        match (method.as_str(), segments.as_slice()) {
            ("GET", ["drive", "v3", "files"]) => {
                let raw = q.get("q").cloned().unwrap_or_default();
                let quoted: Vec<&str> = raw.split('\'').collect();
                let (name, parent) = (quoted[1], quoted[5]);
                let found: Vec<Value> = fake
                    .files
                    .iter()
                    .filter(|(_, f)| f.folder && !f.trashed && f.name == name && f.parents == [parent])
                    .map(|(id, _)| json!({ "id": id }))
                    .collect();
                axum::Json(json!({ "files": found })).into_response()
            }
            ("POST", ["drive", "v3", "files"]) => {
                let id = fake.id();
                let parents = vec![json_body["parents"][0].as_str().unwrap().to_owned()];
                let name = json_body["name"].as_str().unwrap().to_owned();
                fake.files.insert(
                    id.clone(),
                    FakeFile {
                        name,
                        parents,
                        folder: true,
                        ..FakeFile::default()
                    },
                );
                axum::Json(json!({ "id": id })).into_response()
            }
            ("GET", ["drive", "v3", "files", id]) => match fake.files.get(*id) {
                Some(f) => axum::Json(Fake::view(id, f)).into_response(),
                None => status(StatusCode::NOT_FOUND),
            },
            ("PATCH", ["drive", "v3", "files", id]) => {
                let Some(f) = fake.files.get_mut(*id) else {
                    return status(StatusCode::NOT_FOUND);
                };
                if let Some(name) = json_body["name"].as_str() {
                    f.name = name.to_owned();
                }
                if let Some(trashed) = json_body["trashed"].as_bool() {
                    f.trashed = trashed;
                }
                if let Some(remove) = q.get("removeParents") {
                    f.parents.retain(|p| !remove.split(',').any(|r| r == p));
                }
                if let Some(add) = q.get("addParents") {
                    f.parents.push(add.clone());
                }
                axum::Json(json!({ "id": id })).into_response()
            }
            ("DELETE", ["drive", "v3", "files", id]) => match fake.files.remove(*id) {
                Some(_) => StatusCode::NO_CONTENT.into_response(),
                None => status(StatusCode::NOT_FOUND),
            },
            ("POST", ["drive", "v3", "files", id, "permissions"]) => {
                assert_eq!(json_body, json!({ "role": "reader", "type": "anyone" }));
                fake.files.get_mut(*id).unwrap().public = true;
                axum::Json(json!({ "id": "anyoneWithLink" })).into_response()
            }
            ("DELETE", ["drive", "v3", "files", id, "permissions", "anyoneWithLink"]) => {
                let f = fake.files.get_mut(*id).unwrap();
                if !f.public {
                    return status(StatusCode::NOT_FOUND);
                }
                f.public = false;
                StatusCode::NO_CONTENT.into_response()
            }
            ("POST", ["upload", "drive", "v3", "files"])
            | ("PATCH", ["upload", "drive", "v3", "files", _]) => {
                assert_eq!(q.get("uploadType").map(String::as_str), Some("resumable"));
                let target = segments.get(4).map(|id| (*id).to_owned());
                let session = format!("s{}", fake.sessions.len() + 1);
                fake.sessions.insert(session.clone(), (target, json_body));
                let location = format!("{}session/{session}", fake.base);
                ([(header::LOCATION, location)], StatusCode::OK).into_response()
            }
            ("PUT", ["session", session]) => {
                let (target, meta) = fake.sessions.remove(*session).unwrap();
                let mime = headers[header::CONTENT_TYPE].to_str().unwrap().to_owned();
                fake.uploads += 1;
                let id = if let Some(id) = target {
                    id
                } else {
                    let id = fake.id();
                    let file = FakeFile {
                        name: meta["name"].as_str().unwrap().to_owned(),
                        parents: vec![meta["parents"][0].as_str().unwrap().to_owned()],
                        ..FakeFile::default()
                    };
                    fake.files.insert(id.clone(), file);
                    id
                };
                let f = fake.files.get_mut(&id).unwrap();
                f.content = body.to_vec();
                f.mime = mime;
                let view = Fake::view(&id, f);
                axum::Json(view).into_response()
            }
            _ => status(StatusCode::NOT_IMPLEMENTED),
        }
    }

    /// Serve the fake on a free port; returns it and its base URL.
    async fn mock_google() -> (Shared, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/", listener.local_addr().unwrap());
        let fake: Shared = Arc::new(Mutex::new(Fake {
            base: base.clone(),
            ..Fake::default()
        }));
        let app = axum::Router::new().fallback(google).with_state(fake.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (fake, base)
    }

    async fn google_ctx(db: PgPool, base: &str) -> Ctx {
        test_ctx(
            db,
            &[
                ("GOOGLE_CLIENT_ID", "cid"),
                ("GOOGLE_CLIENT_SECRET", "csecret"),
                ("GOOGLE_OAUTH_URL", base),
                ("GOOGLE_API_URL", base),
            ],
        )
        .await
    }

    /// A Google account whose access token expired an hour ago.
    async fn link_google(ctx: &Ctx, user_id: &str) {
        let secret = &ctx.config.better_auth_secret;
        let now = Utc::now().naive_utc();
        sqlx::query!(
            r#"INSERT INTO account (id, "accountId", "providerId", "userId", "accessToken", "refreshToken",
                "accessTokenExpiresAt", scope, "updatedAt")
            VALUES ($1, 'google-1', 'google', $2, $3, $4, $5, $6, $7)"#,
            new_cuid(),
            user_id,
            better_auth::encrypt(secret, "stale-token").unwrap(),
            better_auth::encrypt(secret, "refresh-1").unwrap(),
            now - chrono::TimeDelta::hours(1),
            format!("openid,{DRIVE_SCOPE}"),
            now,
        )
        .execute(&ctx.db)
        .await
        .unwrap();
    }

    async fn sync(ctx: &Ctx, file_id: &str) -> Value {
        run(
            ctx,
            DriveJob::Sync {
                file_id: file_id.to_owned(),
            },
        )
        .await
        .unwrap()
    }

    struct LinkRow {
        status: String,
        drive_file_id: Option<String>,
        synced_object_key: Option<String>,
        last_error: Option<String>,
    }

    async fn link_row(ctx: &Ctx, file_id: &str) -> LinkRow {
        sqlx::query_as!(
            LinkRow,
            r#"SELECT status::text AS "status!", "driveFileId" AS drive_file_id,
                "syncedObjectKey" AS synced_object_key, "lastError" AS last_error
            FROM drive_link WHERE "fileId" = $1"#,
            file_id
        )
        .fetch_one(&ctx.db)
        .await
        .unwrap()
    }

    async fn exec(ctx: &Ctx, sql: &'static str, file_id: &str) {
        sqlx::query(sql).bind(file_id).execute(&ctx.db).await.unwrap();
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn sync_mirrors_content_metadata_sharing_and_deletes(db: PgPool) {
        let (fake, base) = mock_google().await;
        let ctx = google_ctx(db, &base).await;
        let user = insert_user(&ctx.db, Role::Viewer).await;
        link_google(&ctx, &user).await;
        let key = put(&ctx.storage, b"hello drive", "text/plain").await;
        let file = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: Some(&user),
                display_name: "report.txt",
                mime_type: "text/plain",
                object_key: &key,
                size: 11,
                scan_status: None,
                visibility: Visibility::Private,
            },
        )
        .await;
        exec(
            &ctx,
            r#"UPDATE file SET "folderPath" = '/docs/q1' WHERE id = $1"#,
            &file,
        )
        .await;
        sqlx::query!(
            r#"INSERT INTO drive_link (id, "fileId", "userId", sharing, "updatedAt")
            VALUES ($1, $2, $3, 'PUBLIC', now())"#,
            new_cuid(),
            file,
            user
        )
        .execute(&ctx.db)
        .await
        .unwrap();

        // First sync: refresh the token, create Anticloud/docs/q1, upload, share by link.
        let result = sync(&ctx, &file).await;
        let drive_id = result["driveFileId"].as_str().unwrap().to_owned();
        {
            let fake = fake.lock().unwrap();
            let copy = &fake.files[&drive_id];
            assert_eq!(copy.content, b"hello drive");
            assert_eq!(copy.mime, "text/plain");
            assert!(copy.public);
            assert_eq!(fake.folder_chain(&copy.parents[0]), ["Anticloud", "docs", "q1"]);
        }
        let row = link_row(&ctx, &file).await;
        assert_eq!(row.status, "SYNCED");
        assert_eq!(row.drive_file_id.as_deref(), Some(drive_id.as_str()));
        assert_eq!(row.synced_object_key.as_deref(), Some(key.as_str()));
        let account = sqlx::query!(
            r#"SELECT "accessToken" AS "token!", "accessTokenExpiresAt" AS "expires!" FROM account WHERE "userId" = $1"#,
            user
        )
        .fetch_one(&ctx.db)
        .await
        .unwrap();
        assert!(better_auth::is_likely_encrypted(&account.token));
        assert_eq!(
            better_auth::decrypt(&ctx.config.better_auth_secret, &account.token).unwrap(),
            TOKEN
        );
        assert!(account.expires > Utc::now().naive_utc());

        // Rename, move and make private: metadata only, no new upload.
        exec(
            &ctx,
            r#"UPDATE file SET "displayName" = 'renamed.txt', "folderPath" = '/archive' WHERE id = $1"#,
            &file,
        )
        .await;
        exec(
            &ctx,
            r#"UPDATE drive_link SET sharing = 'PRIVATE' WHERE "fileId" = $1"#,
            &file,
        )
        .await;
        sync(&ctx, &file).await;
        {
            let fake = fake.lock().unwrap();
            let copy = &fake.files[&drive_id];
            assert_eq!(copy.name, "renamed.txt");
            assert!(!copy.public);
            assert_eq!(fake.folder_chain(&copy.parents[0]), ["Anticloud", "archive"]);
            assert_eq!(copy.parents.len(), 1);
            assert_eq!(fake.files.values().filter(|f| f.name == "Anticloud").count(), 1);
            assert_eq!(fake.uploads, 1);
        }

        // Scan guard: infected content is never pushed, the old revision stays.
        let infected = put(&ctx.storage, b"X5O!P%@AP", "text/plain").await;
        sqlx::query!(
            r#"UPDATE file SET "objectKey" = $2, "scanStatus" = 'INFECTED' WHERE id = $1"#,
            file,
            infected
        )
        .execute(&ctx.db)
        .await
        .unwrap();
        sync(&ctx, &file).await;
        assert_eq!(fake.lock().unwrap().uploads, 1);
        assert_eq!(
            link_row(&ctx, &file).await.synced_object_key.as_deref(),
            Some(key.as_str())
        );

        // Cleared content follows as a new revision of the same Drive file.
        let clean = put(&ctx.storage, b"version two", "text/plain").await;
        sqlx::query!(
            r#"UPDATE file SET "objectKey" = $2, "scanStatus" = 'CLEAN' WHERE id = $1"#,
            file,
            clean
        )
        .execute(&ctx.db)
        .await
        .unwrap();
        sync(&ctx, &file).await;
        {
            let fake = fake.lock().unwrap();
            assert_eq!(fake.uploads, 2);
            assert_eq!(fake.files[&drive_id].content, b"version two");
        }
        assert_eq!(
            link_row(&ctx, &file).await.synced_object_key.as_deref(),
            Some(clean.as_str())
        );

        // Trash cascades; the delete job removes the copy, and a second run is still fine.
        exec(
            &ctx,
            r#"UPDATE file SET "deletedAt" = now() WHERE id = $1"#,
            &file,
        )
        .await;
        sync(&ctx, &file).await;
        assert!(fake.lock().unwrap().files[&drive_id].trashed);
        let delete = DriveJob::Delete {
            user_id: user.clone(),
            drive_file_id: drive_id.clone(),
        };
        assert_eq!(
            run(&ctx, delete.clone()).await.unwrap(),
            json!({ "deleted": drive_id })
        );
        assert!(fake.lock().unwrap().file_named("renamed.txt").is_none());
        run(&ctx, delete).await.unwrap();

        // Copy gone while trashed: the link is cleared; restoring recreates it.
        assert_eq!(sync(&ctx, &file).await["state"], "trashed");
        assert_eq!(link_row(&ctx, &file).await.drive_file_id, None);
        exec(&ctx, r#"UPDATE file SET "deletedAt" = NULL WHERE id = $1"#, &file).await;
        let recreated = sync(&ctx, &file).await;
        assert_ne!(recreated["driveFileId"], json!(drive_id));
        assert_eq!(fake.lock().unwrap().uploads, 3);
        assert_eq!(fake.lock().unwrap().tokens_issued, 1);

        // Disconnected: the job completes with the reason and the link shows the error.
        sqlx::query!(r#"DELETE FROM account WHERE "userId" = $1"#, user)
            .execute(&ctx.db)
            .await
            .unwrap();
        let result = sync(&ctx, &file).await;
        assert_eq!(
            result["error"],
            "Google Drive is not connected. Reconnect it in Settings."
        );
        let row = link_row(&ctx, &file).await;
        assert_eq!(row.status, "ERROR");
        assert_eq!(row.last_error.as_deref(), result["error"].as_str());
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn jobs_are_a_no_op_while_drive_is_disabled(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let result = run(&ctx, DriveJob::Sync { file_id: "f1".into() }).await.unwrap();
        assert_eq!(result, json!({ "skipped": "Google Drive integration disabled" }));
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_failing_google_fails_the_attempt_for_a_retry(db: PgPool) {
        let (_fake, base) = mock_google().await;
        let ctx = google_ctx(db, &base).await;
        let user = insert_user(&ctx.db, Role::Viewer).await;
        link_google(&ctx, &user).await;
        // The refresh token is wrong: no token now, but nothing for the user to fix yet.
        sqlx::query!(
            r#"UPDATE account SET "refreshToken" = $2 WHERE "userId" = $1"#,
            user,
            better_auth::encrypt(&ctx.config.better_auth_secret, "revoked").unwrap()
        )
        .execute(&ctx.db)
        .await
        .unwrap();
        let job = DriveJob::Delete {
            user_id: user,
            drive_file_id: "d1".into(),
        };
        let err = run(&ctx, job).await.unwrap_err();
        assert!(err.to_string().contains("Could not obtain a Google access token"));
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_linker_without_access_gets_no_new_content(db: PgPool) {
        let (fake, base) = mock_google().await;
        let ctx = google_ctx(db, &base).await;
        let former = insert_user(&ctx.db, Role::Viewer).await;
        let owner = insert_user(&ctx.db, Role::Viewer).await;
        link_google(&ctx, &former).await;
        let key = put(&ctx.storage, b"before", "text/plain").await;
        let file = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: Some(&former),
                display_name: "handover.txt",
                mime_type: "text/plain",
                object_key: &key,
                size: 6,
                scan_status: None,
                visibility: Visibility::Private,
            },
        )
        .await;
        sqlx::query(
            r#"INSERT INTO drive_link (id, "fileId", "userId", sharing, "updatedAt")
            VALUES ('l1', $1, $2, 'PUBLIC', now())"#,
        )
        .bind(&file)
        .bind(&former)
        .execute(&ctx.db)
        .await
        .unwrap();
        let drive_id = sync(&ctx, &file).await["driveFileId"]
            .as_str()
            .unwrap()
            .to_owned();

        // Moved into an isolated folder the linker is no member of, changed there, then closed.
        let secret = put(&ctx.storage, b"after", "text/plain").await;
        sqlx::query(r#"INSERT INTO folder (id, path, name, "ownerId", isolated) VALUES ('v', '/vault', 'vault', $1, TRUE)"#)
            .bind(&owner)
            .execute(&ctx.db)
            .await
            .unwrap();
        sqlx::query(r#"UPDATE file SET "folderPath" = '/vault', "objectKey" = $2 WHERE id = $1"#)
            .bind(&file)
            .bind(&secret)
            .execute(&ctx.db)
            .await
            .unwrap();
        invalidate(&ctx.redis, None, Some(&file)).await.unwrap();
        exec(
            &ctx,
            r#"UPDATE drive_link SET sharing = 'PRIVATE' WHERE "fileId" = $1"#,
            &file,
        )
        .await;
        sync(&ctx, &file).await;
        {
            let fake = fake.lock().unwrap();
            assert_eq!(fake.files[&drive_id].content, b"before");
            assert!(!fake.files[&drive_id].public, "closing the copy still works");
        }

        // A disabled owner is cut off the same way.
        exec(&ctx, r#"UPDATE file SET "folderPath" = '/' WHERE id = $1"#, &file).await;
        invalidate(&ctx.redis, None, Some(&file)).await.unwrap();
        exec(
            &ctx,
            r#"UPDATE "user" SET "disabledAt" = now() WHERE id = $1"#,
            &former,
        )
        .await;
        sync(&ctx, &file).await;
        assert_eq!(fake.lock().unwrap().uploads, 1);
        drop_bucket(&ctx.storage).await;
    }
}
