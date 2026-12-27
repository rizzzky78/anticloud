//! File listings, detail and metadata mutations (R5; replaces `GET /api/files`,
//! `lib/file-meta.ts` and the server actions of `actions/files.ts`, `actions/file-config.ts`,
//! `actions/stars.ts`, `actions/versions.ts`, `actions/duplicates.ts`, `actions/compress.ts`,
//! plus the storage page queries).
//!
//! Handlers only extract, call one `core` service and map the result; every access decision
//! and cache bust happens in the service. Mutations return the TS action's `data` shape.

use anticloud_core::access::{self, AccessUser};
use anticloud_core::duplicates::{FileIntegrity, file_integrity};
use anticloud_core::error::AppError;
use anticloud_core::files::compress::{self, JobIdResult};
use anticloud_core::files::lifecycle::{
    self, BulkDeleteResult, FileFlag, PasswordResult, PermanentToken, UnlockResult,
};
use anticloud_core::files::list::{self, DeletedFilePage, ListOptions};
use anticloud_core::files::meta::{FileDetail, PublicFileView, file_detail, public_file_view};
use anticloud_core::files::usage::{StorageSummary, storage_summary};
use anticloud_core::files::{Actor, FileIdResult, FilePage, FileSort, SortDir, mutate};
use anticloud_core::model::{Role, Visibility};
use anticloud_core::paths::folder_path_param;
use anticloud_core::scan::ScanPolicy;
use anticloud_core::search::SearchPage;
use anticloud_core::session::AuthUser;
use anticloud_core::stars::{self, StarResult};
use anticloud_core::versions::{self, FileVersionEntry, RestoreResult, VersionDeleted};
use axum::extract::{Path, State};
use axum::http::header::SET_COOKIE;
use axum::http::{HeaderMap, HeaderValue};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use utoipa::IntoParams;
use validator::Validate;

use super::search::{SearchQuery, search_page};
use crate::AppState;
use crate::error::ApiResult;
use crate::extract::{
    ClientIp, CurrentUser, Editor, Guest, MaybeUser, UnlockedFile, ValidJson, ValidQuery, Viewer,
    assert_unlocked, cookie, lift_unlocked,
};

/// File routes.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/files", get(list_files))
        .route("/api/v1/files/bulk-delete", post(bulk_delete))
        .route("/api/v1/public/files/{id}", get(public_view))
        .route(
            "/api/v1/files/{id}",
            get(detail).patch(rename).delete(soft_delete),
        )
        .route("/api/v1/files/{id}/move", post(move_file))
        .route("/api/v1/files/{id}/visibility", put(set_visibility))
        .route("/api/v1/files/{id}/star", get(is_starred).put(set_starred))
        .route("/api/v1/files/{id}/ttl", put(set_ttl))
        .route("/api/v1/files/{id}/recover", post(recover))
        .route("/api/v1/files/{id}/restore", post(restore))
        .route(
            "/api/v1/files/{id}/permanent",
            axum::routing::delete(delete_permanently),
        )
        .route("/api/v1/files/{id}/read-only", put(set_read_only))
        .route(
            "/api/v1/files/{id}/mention-restricted",
            put(set_mention_restricted),
        )
        .route("/api/v1/files/{id}/password", put(set_password))
        .route("/api/v1/files/{id}/unlock", post(unlock))
        .route(
            "/api/v1/files/{id}/permanent-token",
            post(generate_token).delete(revoke_token),
        )
        .route("/api/v1/files/{id}/versions", get(list_versions))
        .route("/api/v1/files/{id}/versions/{vid}/restore", post(restore_version))
        .route(
            "/api/v1/files/{id}/versions/{vid}",
            axum::routing::delete(delete_version),
        )
        .route("/api/v1/versions/{vid}/restore", post(restore_version_by_id))
        .route(
            "/api/v1/versions/{vid}",
            axum::routing::delete(delete_version_by_id),
        )
        .route("/api/v1/files/{id}/integrity", get(integrity))
        .route("/api/v1/files/{id}/compress", post(compress_file))
        .route("/api/v1/files/{id}/promote-derivative", post(promote_derivative))
        .route("/api/v1/storage/summary", get(summary))
}

/// OpenAPI paths of this module (merged by `crate::openapi`).
#[derive(utoipa::OpenApi)]
#[openapi(paths(
    list_files,
    detail,
    public_view,
    rename,
    move_file,
    set_visibility,
    set_starred,
    is_starred,
    set_ttl,
    soft_delete,
    bulk_delete,
    recover,
    restore,
    delete_permanently,
    set_read_only,
    set_mention_restricted,
    set_password,
    unlock,
    generate_token,
    revoke_token,
    list_versions,
    restore_version,
    delete_version,
    restore_version_by_id,
    delete_version_by_id,
    integrity,
    compress_file,
    promote_derivative,
    summary
))]
pub(crate) struct ApiDoc;

/// The resolver's view of a signed-in caller.
pub(super) fn access_user(user: &AuthUser) -> AccessUser<'_> {
    AccessUser {
        id: &user.id,
        role: user.role,
    }
}

/// The caller of a mutation.
pub(super) fn actor<'a>(user: &'a AuthUser, ip: &'a ClientIp) -> Actor<'a> {
    Actor {
        id: &user.id,
        role: user.role,
        name: &user.name,
        ip: &ip.0,
    }
}

/// Which listing `GET /api/files` returns.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
enum View {
    #[default]
    Folder,
    Starred,
    Recent,
    Trash,
    Search,
    /// The folder view as an anonymous visitor sees it, whoever asks (the `/public` browser).
    Public,
}

/// `GET /api/files` query (same contract as the TS route).
#[derive(Debug, Deserialize, Validate, IntoParams)]
#[serde(rename_all = "camelCase")]
#[into_params(parameter_in = Query)]
struct ListQuery {
    /// Listing (default `folder`; `folder` and `public` are open to guests).
    #[serde(default)]
    #[param(inline)]
    view: View,
    /// Folder of the `folder`/`public` view; omitted = every visible file.
    #[validate(length(max = 4096, message = "Input is too long"))]
    folder_path: Option<String>,
    /// Rows per page, 1–200 (default 50).
    #[validate(range(min = 1, max = 200, message = "pageSize must be between 1 and 200"))]
    page_size: Option<i64>,
    /// Rows to skip in the `folder`/`public` view (ignored with a cursor).
    #[validate(range(min = 0, message = "offset must not be negative"))]
    offset: Option<i64>,
    /// Sort of the `folder` view (default `date`).
    #[param(inline)]
    sort: Option<FileSort>,
    /// Sort direction of the `folder` view.
    #[param(inline)]
    dir: Option<SortDir>,
    /// `nextCursor` of the previous page.
    #[validate(length(max = 2048))]
    cursor: Option<String>,
    /// `prevCursor` of the following page (`folder` view).
    #[validate(length(max = 2048))]
    before: Option<String>,
}

/// Body of `GET /api/files`: a bucketed page, a recycle-bin page for `view=trash`, or a result
/// page for `view=search`.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(untagged)]
enum FileListing {
    /// `folder`, `starred` and `recent`.
    Files(FilePage),
    /// `trash`.
    Trash(DeletedFilePage),
    /// `search`.
    Search(SearchPage),
}

/// Keyset-paginated listings. `folder`/`public`/`starred`/`recent` → `{buckets, nextCursor,
/// prevCursor}`, `trash` → `{files, nextCursor}`. Guests may only use the folder and public
/// views; `public` ignores the session.
/// `view=search` takes the query parameters of `GET /api/v1/search` and answers like it
/// (`{results, nextCursor}`): the search page loads its further pages here.
#[utoipa::path(get, path = "/api/files", tag = "files", security((), ("session_cookie" = [])),
    params(ListQuery), responses((status = 200, body = FileListing)))]
async fn list_files(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    headers: HeaderMap,
    ValidQuery(q): ValidQuery<ListQuery>,
    ValidQuery(search): ValidQuery<SearchQuery>,
) -> ApiResult<Json<FileListing>> {
    let ctx = &state.0;
    let policy = ScanPolicy::from(&*ctx.config);
    let signed_in = || user.as_ref().ok_or_else(AppError::unauthorized);
    let (cursor, size) = (q.cursor.as_deref(), q.page_size);
    let mut listing = match q.view {
        View::Folder | View::Public => {
            let caller = user.as_ref().filter(|_| q.view == View::Folder).map(access_user);
            let options = ListOptions {
                folder_path: q.folder_path.as_deref().map(folder_path_param).transpose()?,
                page_size: q.page_size,
                offset: q.offset,
                cursor: q.cursor,
                before: q.before,
                sort: q.sort.unwrap_or_default(),
                dir: q.dir,
            };
            FileListing::Files(list::list_files_page(&ctx.db, policy, caller, &options).await?)
        }
        View::Starred => {
            let user = access_user(signed_in()?);
            FileListing::Files(list::list_starred_page(&ctx.db, policy, user, cursor, size).await?)
        }
        View::Recent => {
            let user = access_user(signed_in()?);
            FileListing::Files(list::list_recent_page(&ctx.db, policy, user, cursor, size).await?)
        }
        View::Trash => {
            let user = access_user(signed_in()?);
            FileListing::Trash(list::list_deleted_page(&ctx.db, user, cursor, size).await?)
        }
        View::Search => {
            let user = signed_in()?;
            FileListing::Search(search_page(&ctx.db, &ctx.redis, &ctx.config, user, &headers, &search).await?)
        }
    };
    if let FileListing::Files(page) = &mut listing {
        let files = page.buckets.iter_mut().flat_map(|b| b.files.iter_mut());
        let locks = files.map(|f| (f.id.as_str(), &mut f.locked));
        lift_unlocked(&ctx.db, &ctx.config, &headers, locks).await?;
    }
    Ok(Json(listing))
}

/// Everything the file detail page renders; `404` when missing or unreadable.
#[utoipa::path(get, path = "/api/v1/files/{id}", tag = "files", responses((status = 200, body = FileDetail)))]
async fn detail(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<FileDetail>> {
    let unlock = cookie(&headers, &anticloud_core::file_password::unlock_cookie_name(&id));
    Ok(Json(
        file_detail(&state.0, access_user(&user), &id, unlock).await?,
    ))
}

/// The guest-capable viewer of `/public/[id]`; `404` when missing, gone or unreadable.
#[utoipa::path(get, path = "/api/v1/public/files/{id}", tag = "files", security((), ("session_cookie" = [])),
    params(("id" = String, Path)), responses((status = 200, body = PublicFileView), (status = 404)))]
async fn public_view(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<PublicFileView>> {
    let unlock = cookie(&headers, &anticloud_core::file_password::unlock_cookie_name(&id));
    let viewer = user.as_ref().map(access_user);
    Ok(Json(public_file_view(&state.0, viewer, &id, unlock).await?))
}

/// `PATCH /api/v1/files/:id` body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = FileRenameBody)]
struct RenameBody {
    #[validate(length(max = 2048, message = "Input is too long"))]
    display_name: String,
}

/// Rename a file (`renameFile`).
#[utoipa::path(patch, path = "/api/v1/files/{id}", tag = "files", request_body = RenameBody,
    responses((status = 200, body = FileIdResult)))]
async fn rename(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<RenameBody>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        mutate::rename(&state.0, &actor(&user, &ip), &id, &body.display_name).await?,
    ))
}

/// Move body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = FileMoveBody)]
struct MoveBody {
    #[validate(length(max = 4096, message = "Input is too long"))]
    folder_path: String,
}

/// Move a file to another folder (`moveFile`).
#[utoipa::path(post, path = "/api/v1/files/{id}/move", tag = "files", request_body = MoveBody,
    responses((status = 200, body = FileIdResult)))]
async fn move_file(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<MoveBody>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        mutate::move_file(&state.0, &actor(&user, &ip), &id, &body.folder_path).await?,
    ))
}

/// Visibility body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
struct VisibilityBody {
    visibility: Visibility,
}

/// Change a file's visibility (`setVisibility`).
#[utoipa::path(put, path = "/api/v1/files/{id}/visibility", tag = "files", request_body = VisibilityBody,
    responses((status = 200, body = FileIdResult)))]
async fn set_visibility(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<VisibilityBody>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        mutate::set_visibility(&state.0, &actor(&user, &ip), &id, body.visibility).await?,
    ))
}

/// Star body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
struct StarBody {
    starred: bool,
}

/// Star or unstar a file (`setStarred`).
#[utoipa::path(put, path = "/api/v1/files/{id}/star", tag = "files", request_body = StarBody,
    responses((status = 200, body = StarResult)))]
async fn set_starred(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<StarBody>,
) -> ApiResult<Json<StarResult>> {
    let ctx = &state.0;
    Ok(Json(
        stars::set_starred(&ctx.db, &ctx.redis, access_user(&user), &id, body.starred).await?,
    ))
}

/// Whether the caller starred a file (`isStarred`).
#[utoipa::path(get, path = "/api/v1/files/{id}/star", tag = "files",
    responses((status = 200, body = bool, content_type = "application/json")))]
async fn is_starred(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<String>,
) -> ApiResult<Json<bool>> {
    Ok(Json(stars::is_starred(&state.0.db, &user.id, &id).await?))
}

/// TTL body: ISO-8601 UTC instant, or `null` to clear.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct TtlBody {
    #[validate(length(max = 64, message = "Input is too long"))]
    expires_at: Option<String>,
}

/// Set or clear a file's TTL (`setTTL`).
#[utoipa::path(put, path = "/api/v1/files/{id}/ttl", tag = "files", request_body = TtlBody,
    responses((status = 200, body = FileIdResult)))]
async fn set_ttl(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<TtlBody>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        lifecycle::set_ttl(&state.0, &actor(&user, &ip), &id, body.expires_at.as_deref()).await?,
    ))
}

/// Move a file to the recycle bin (`softDeleteFile`).
#[utoipa::path(delete, path = "/api/v1/files/{id}", tag = "files", responses((status = 200, body = FileIdResult)))]
async fn soft_delete(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        lifecycle::soft_delete(&state.0, &actor(&user, &ip), &id).await?,
    ))
}

/// Bulk delete body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct BulkBody {
    #[validate(length(max = 1000, message = "Input is too long"))]
    file_ids: Vec<String>,
}

/// Trash up to 200 files, each on its own (`bulkSoftDeleteFiles`).
#[utoipa::path(post, path = "/api/v1/files/bulk-delete", tag = "files", request_body = BulkBody,
    responses((status = 200, body = BulkDeleteResult)))]
async fn bulk_delete(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    ValidJson(body): ValidJson<BulkBody>,
) -> ApiResult<Json<BulkDeleteResult>> {
    Ok(Json(
        lifecycle::bulk_soft_delete(&state.0, &actor(&user, &ip), &body.file_ids).await?,
    ))
}

/// Recover any trashed file; superadmins only (`recoverFile`).
#[utoipa::path(post, path = "/api/v1/files/{id}/recover", tag = "files", responses((status = 200, body = FileIdResult)))]
async fn recover(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(lifecycle::recover(&state.0, &actor(&user, &ip), &id).await?))
}

/// Restore a trashed file the caller manages (`restoreFile`).
#[utoipa::path(post, path = "/api/v1/files/{id}/restore", tag = "files", responses((status = 200, body = FileIdResult)))]
async fn restore(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(lifecycle::restore(&state.0, &actor(&user, &ip), &id).await?))
}

/// Permanently delete a trashed file (`deleteFilePermanently`).
#[utoipa::path(delete, path = "/api/v1/files/{id}/permanent", tag = "files",
    responses((status = 200, body = FileIdResult)))]
async fn delete_permanently(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        lifecycle::delete_permanently(&state.0, &actor(&user, &ip), &id).await?,
    ))
}

/// Read-only body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct ReadOnlyBody {
    is_read_only: bool,
}

/// Set or lift the read-only flag (`setReadOnly`).
#[utoipa::path(put, path = "/api/v1/files/{id}/read-only", tag = "files", request_body = ReadOnlyBody,
    responses((status = 200, body = FileIdResult)))]
async fn set_read_only(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<ReadOnlyBody>,
) -> ApiResult<Json<FileIdResult>> {
    let actor = actor(&user, &ip);
    Ok(Json(
        lifecycle::set_flag(&state.0, &actor, &id, FileFlag::ReadOnly, body.is_read_only).await?,
    ))
}

/// Mention-restriction body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
struct MentionRestrictedBody {
    is_mention_restricted: bool,
}

/// Enable or disable mention-restricted access (`setMentionRestricted`).
#[utoipa::path(put, path = "/api/v1/files/{id}/mention-restricted", tag = "files",
    request_body = MentionRestrictedBody, responses((status = 200, body = FileIdResult)))]
async fn set_mention_restricted(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<MentionRestrictedBody>,
) -> ApiResult<Json<FileIdResult>> {
    let (actor, flag) = (actor(&user, &ip), FileFlag::MentionRestricted);
    Ok(Json(
        lifecycle::set_flag(&state.0, &actor, &id, flag, body.is_mention_restricted).await?,
    ))
}

/// Password body: the new password, or `null` to clear.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
struct PasswordBody {
    #[validate(length(max = 1024, message = "Input is too long"))]
    password: Option<String>,
}

/// Set, change or clear a file's access password (`setFilePassword`).
#[utoipa::path(put, path = "/api/v1/files/{id}/password", tag = "files", request_body = PasswordBody,
    responses((status = 200, body = PasswordResult)))]
async fn set_password(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<PasswordBody>,
) -> ApiResult<Json<PasswordResult>> {
    Ok(Json(
        lifecycle::set_password(&state.0, &actor(&user, &ip), &id, body.password.as_deref()).await?,
    ))
}

/// Unlock body.
#[derive(Debug, Deserialize, Validate, utoipa::ToSchema)]
struct UnlockBody {
    #[validate(length(max = 1024, message = "Input is too long"))]
    password: String,
}

/// Unlock a password-protected file for this browser (`unlockFile`); sets `ac_file_<id>`.
#[utoipa::path(post, path = "/api/v1/files/{id}/unlock", tag = "files", request_body = UnlockBody,
    responses((status = 200, body = UnlockResult)))]
async fn unlock(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    ip: ClientIp,
    headers: HeaderMap,
    Path(id): Path<String>,
    ValidJson(body): ValidJson<UnlockBody>,
) -> ApiResult<Response> {
    let ctx = &state.0;
    let caller = user.as_ref().map(access_user);
    let (result, cookie) = lifecycle::unlock(ctx, caller, &ip.0, &id, &body.password).await?;
    let mut response = Json(result).into_response();
    if let Some(cookie) = cookie {
        let origin = super::share_links::request_origin(&state, &headers);
        let secure = if origin.starts_with("https://") {
            "; Secure"
        } else {
            ""
        };
        let value = format!(
            "{}={}; Path=/; Max-Age={}; HttpOnly; SameSite=Lax{secure}",
            cookie.name, cookie.value, cookie.max_age
        );
        let value = HeaderValue::from_str(&value).map_err(AppError::internal)?;
        response.headers_mut().append(SET_COOKIE, value);
    }
    Ok(response)
}

/// Generate or rotate the permanent URL token (`generatePermanentToken`).
#[utoipa::path(post, path = "/api/v1/files/{id}/permanent-token", tag = "files",
    responses((status = 200, body = PermanentToken)))]
async fn generate_token(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult<Json<PermanentToken>> {
    let origin = super::share_links::request_origin(&state, &headers);
    Ok(Json(
        lifecycle::generate_permanent_token(&state.0, &actor(&user, &ip), &id, &origin).await?,
    ))
}

/// Revoke the permanent URL token (`revokePermanentToken`).
#[utoipa::path(delete, path = "/api/v1/files/{id}/permanent-token", tag = "files",
    responses((status = 200, body = FileIdResult)))]
async fn revoke_token(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        lifecycle::revoke_permanent_token(&state.0, &actor(&user, &ip), &id).await?,
    ))
}

/// Version history, newest first (`getFileVersions`). VIEWER access.
#[utoipa::path(get, path = "/api/v1/files/{id}/versions", tag = "files",
    responses((status = 200, body = Vec<FileVersionEntry>)))]
async fn list_versions(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Viewer>,
    Path(id): Path<String>,
) -> ApiResult<Json<Vec<FileVersionEntry>>> {
    let ctx = &state.0;
    let policy = ScanPolicy::from(&*ctx.config);
    Ok(Json(
        versions::list_versions(&ctx.db, policy, &id, Some(&user.id)).await?,
    ))
}

/// Make a historical version live again (`restoreVersion`).
#[utoipa::path(post, path = "/api/v1/files/{id}/versions/{vid}/restore", tag = "files",
    responses((status = 200, body = RestoreResult)))]
async fn restore_version(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Editor>,
    ip: ClientIp,
    Path((id, vid)): Path<(String, String)>,
) -> ApiResult<Json<RestoreResult>> {
    Ok(Json(
        versions::restore_version(&state.0, &actor(&user, &ip), &id, &vid).await?,
    ))
}

/// Permanently delete one historical version (`deleteVersion`).
#[utoipa::path(delete, path = "/api/v1/files/{id}/versions/{vid}", tag = "files",
    responses((status = 200, body = VersionDeleted)))]
async fn delete_version(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path((id, vid)): Path<(String, String)>,
) -> ApiResult<Json<VersionDeleted>> {
    Ok(Json(
        versions::delete_version(&state.0, &actor(&user, &ip), &id, &vid).await?,
    ))
}

/// Restore a version known only by its id (`restoreVersion({ versionId })`).
#[utoipa::path(post, path = "/api/v1/versions/{vid}/restore", tag = "files",
    params(("vid" = String, Path, description = "Version id")),
    responses((status = 200, body = RestoreResult)))]
async fn restore_version_by_id(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    headers: HeaderMap,
    Path(vid): Path<String>,
) -> ApiResult<Json<RestoreResult>> {
    let ctx = &state.0;
    let file_id = versions::version_file_id(&ctx.db, &vid).await?;
    let caller = Some(access_user(&user));
    let level = access::require(&ctx.db, &ctx.redis, caller, &file_id, Role::Editor).await?;
    assert_unlocked(&ctx.db, &ctx.config, &headers, &file_id, level).await?;
    Ok(Json(
        versions::restore_version(ctx, &actor(&user, &ip), &file_id, &vid).await?,
    ))
}

/// Delete a version known only by its id (`deleteVersion({ versionId })`).
#[utoipa::path(delete, path = "/api/v1/versions/{vid}", tag = "files",
    params(("vid" = String, Path, description = "Version id")),
    responses((status = 200, body = VersionDeleted)))]
async fn delete_version_by_id(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(vid): Path<String>,
) -> ApiResult<Json<VersionDeleted>> {
    let file_id = versions::version_file_id(&state.0.db, &vid).await?;
    Ok(Json(
        versions::delete_version(&state.0, &actor(&user, &ip), &file_id, &vid).await?,
    ))
}

/// Checksum and readable duplicates (`getFileIntegrity`).
#[utoipa::path(get, path = "/api/v1/files/{id}/integrity", tag = "files",
    responses((status = 200, body = FileIntegrity)))]
async fn integrity(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    _: UnlockedFile<Guest>,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIntegrity>> {
    let ctx = &state.0;
    Ok(Json(
        file_integrity(&ctx.db, &ctx.redis, access_user(&user), &id).await?,
    ))
}

/// Queue a gzip derivative (`compress`).
#[utoipa::path(post, path = "/api/v1/files/{id}/compress", tag = "files", responses((status = 200, body = JobIdResult)))]
async fn compress_file(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<JobIdResult>> {
    Ok(Json(compress::compress(&state.0, &actor(&user, &ip), &id).await?))
}

/// Make a derivative (`:id`) the primary content of its source (`promoteDerivative`).
#[utoipa::path(post, path = "/api/v1/files/{id}/promote-derivative", tag = "files",
    responses((status = 200, body = FileIdResult)))]
async fn promote_derivative(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    ip: ClientIp,
    Path(id): Path<String>,
) -> ApiResult<Json<FileIdResult>> {
    Ok(Json(
        compress::promote_derivative(&state.0, &actor(&user, &ip), &id).await?,
    ))
}

/// The storage page: own usage, plus the system view for admins.
#[utoipa::path(get, path = "/api/v1/storage/summary", tag = "storage", responses((status = 200, body = StorageSummary)))]
async fn summary(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
) -> ApiResult<Json<StorageSummary>> {
    Ok(Json(storage_summary(&state.0, &user.id, user.role).await?))
}
