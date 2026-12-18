//! Rename, move and visibility (R5.2; port of `actions/files.ts`). Pure metadata writes: the
//! stored object is never touched.

use serde_json::json;

use crate::access::write::{assert_not_read_only, assert_write_access};
use crate::access::{assert_can_upload, invalidate};
use crate::audit::{AuditAction, AuditTarget};
use crate::ctx::Ctx;
use crate::drive;
use crate::error::AppResult;
use crate::files::index::{bump_search_epoch, update_search_vector};
use crate::files::meta::bust_file_meta;
use crate::files::{Actor, FileIdResult, audit_as};
use crate::model::Visibility;
use crate::paths::{display_name_param, folder_path_param};

/// Rename a file (`renameFile`). Manage access; refused on read-only files. `display_name`
/// is validated and sanitised like `displayNameSchema`.
pub async fn rename(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    display_name: &str,
) -> AppResult<FileIdResult> {
    let display_name = display_name_param(display_name)?;
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    assert_not_read_only(file.is_read_only, actor.role)?;

    sqlx::query!(
        r#"UPDATE file SET "displayName" = $2 WHERE id = $1"#,
        file_id,
        display_name
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    drive::queue_sync_files(ctx, &[file_id]).await;
    update_search_vector(&ctx.db, file_id).await?;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({ "oldName": file.display_name, "newName": display_name });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileRename,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(FileIdResult::new(file_id))
}

/// Move a file to another folder (`moveFile`). Manage access on the file, upload access on
/// the destination (so isolated folders the caller is not a member of refuse with `403`).
pub async fn move_file(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    folder_path: &str,
) -> AppResult<FileIdResult> {
    let folder_path = folder_path_param(folder_path)?;
    let file = assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    assert_not_read_only(file.is_read_only, actor.role)?;
    assert_can_upload(&ctx.db, actor.access(), &folder_path).await?;

    sqlx::query!(
        r#"UPDATE file SET "folderPath" = $2 WHERE id = $1"#,
        file_id,
        folder_path
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    drive::queue_sync_files(ctx, &[file_id]).await;
    /* Folder grants are inherited, so a move can change who has access. */
    invalidate(&ctx.redis, None, Some(file_id)).await?;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({ "oldPath": file.folder_path, "newPath": folder_path });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileMove,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(FileIdResult::new(file_id))
}

/// Change a file's visibility (`setVisibility`). Manage access; allowed on read-only files
/// (it is access configuration, not content). Evicts every cached decision on the file.
pub async fn set_visibility(
    ctx: &Ctx,
    actor: &Actor<'_>,
    file_id: &str,
    visibility: Visibility,
) -> AppResult<FileIdResult> {
    assert_write_access(&ctx.db, &ctx.redis, actor.access(), file_id, false).await?;
    sqlx::query!(
        r#"UPDATE file SET visibility = $2 WHERE id = $1"#,
        file_id,
        visibility as Visibility
    )
    .execute(&ctx.db)
    .await?;
    bust_file_meta(&ctx.redis, file_id).await;
    invalidate(&ctx.redis, None, Some(file_id)).await?;
    bump_search_epoch(&ctx.redis).await;
    let metadata = json!({ "visibility": visibility });
    audit_as(
        &ctx.db,
        actor,
        AuditAction::FileVisibility,
        AuditTarget::File,
        file_id,
        Some(metadata),
    )
    .await;
    Ok(FileIdResult::new(file_id))
}
