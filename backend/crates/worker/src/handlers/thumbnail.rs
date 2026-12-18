//! `THUMBNAIL` jobs (R10.4; port of `lib/thumbnails.ts#generateThumbnail`).
//!
//! Renders the current content of a file to a WebP thumbnail and swaps it in. Every write is
//! guarded by the `objectKey` that was rendered: if the content changed meanwhile, the new
//! thumbnail is discarded (that change queued a fresh job). A `None` render, or an error on the
//! last attempt, marks the content as failed so the backfill does not queue it again.

use anticloud_core::ctx::Ctx;
use anticloud_core::model::{File, ScanStatus};
use anticloud_core::preview_kind::{office_extension, render_kind_for, supports_thumbnail};
use anticloud_core::storage::{KeyPrefix, build_object_key};
use chrono::Utc;
use serde_json::json;

use super::render::{Renderer, Source};

/// Render, store and attach the thumbnail of `file_id`; returns `{ thumbnailKey }`.
pub async fn generate_thumbnail(
    ctx: &Ctx,
    renderer: &Renderer,
    file_id: &str,
    last_attempt: bool,
) -> anyhow::Result<serde_json::Value> {
    let none = json!({ "thumbnailKey": null });
    let Some(file) = File::find(&ctx.db, file_id).await? else {
        return Ok(none);
    };
    if file.deleted_at.is_some() {
        return Ok(none);
    }
    // Never feed flagged content to the renderers, and leave content awaiting a verdict to the
    // scan job, which queues this job again once it is CLEAN or SKIPPED. Neither case marks the
    // preview as failed.
    let awaiting_verdict = ctx.config.clamav_enabled()
        && matches!(file.scan_status, Some(ScanStatus::Pending | ScanStatus::Failed));
    if file.scan_status == Some(ScanStatus::Infected) || awaiting_verdict {
        return Ok(none);
    }

    let size = u64::try_from(file.size).unwrap_or(0);
    let office_enabled = ctx.config.office_previews_enabled();
    let kind = render_kind_for(&file.mime_type, &file.display_name)
        .filter(|_| supports_thumbnail(&file.mime_type, size, &file.display_name, office_enabled));
    let Some(kind) = kind else {
        // Content changed to a type without previews: drop a stale thumbnail.
        if let Some(stale) = &file.thumbnail_key {
            sqlx::query!(r#"UPDATE file SET "thumbnailKey" = NULL WHERE id = $1"#, file.id)
                .execute(&ctx.db)
                .await?;
            remove_quietly(ctx, stale).await;
        }
        return Ok(none);
    };

    let source = Source {
        object_key: file.object_key.clone(),
        size,
        office_extension: office_extension(&file.mime_type, &file.display_name),
    };
    let thumb = match renderer.thumbnail(kind, &source).await {
        Ok(thumb) => thumb,
        Err(err) => {
            if last_attempt {
                mark_failed(ctx, &file).await?;
            }
            return Err(err);
        }
    };
    let Some(thumb) = thumb else {
        mark_failed(ctx, &file).await?;
        return Ok(none);
    };
    Ok(match attach(ctx, &file, &thumb).await? {
        Some(key) => json!({ "thumbnailKey": key }),
        None => none,
    })
}

/// Store `thumb` and attach it only if the file still has the content that was rendered;
/// returns the new key, or `None` (and removes the upload) when the content changed. The
/// previous thumbnail object is removed once the new one is attached.
pub async fn attach(ctx: &Ctx, rendered: &File, thumb: &[u8]) -> anyhow::Result<Option<String>> {
    let target = build_object_key(None, KeyPrefix::Thumbnail, None);
    ctx.storage
        .put_stream(&target.key, thumb, Some(thumb.len() as u64), "image/webp")
        .await?;
    let attached = sqlx::query!(
        r#"UPDATE file SET "thumbnailKey" = $3, "thumbnailFailedAt" = NULL
        WHERE id = $1 AND "objectKey" = $2"#,
        rendered.id,
        rendered.object_key,
        target.key,
    )
    .execute(&ctx.db)
    .await?
    .rows_affected();
    if attached != 1 {
        remove_quietly(ctx, &target.key).await;
        return Ok(None);
    }
    if let Some(stale) = &rendered.thumbnail_key {
        remove_quietly(ctx, stale).await;
    }
    Ok(Some(target.key))
}

/// Record that the rendered content produced no preview and drop any stale thumbnail, guarded
/// by `objectKey` like [`attach`].
async fn mark_failed(ctx: &Ctx, rendered: &File) -> anyhow::Result<()> {
    let updated = sqlx::query!(
        r#"UPDATE file SET "thumbnailFailedAt" = $3, "thumbnailKey" = NULL
        WHERE id = $1 AND "objectKey" = $2"#,
        rendered.id,
        rendered.object_key,
        Utc::now().naive_utc(),
    )
    .execute(&ctx.db)
    .await?
    .rows_affected();
    if updated == 1
        && let Some(stale) = &rendered.thumbnail_key
    {
        remove_quietly(ctx, stale).await;
    }
    Ok(())
}

/// Remove an object, logging instead of failing (a leftover thumbnail only costs space).
async fn remove_quietly(ctx: &Ctx, key: &str) {
    if let Err(err) = ctx.storage.remove(key).await {
        tracing::warn!(key, error = %err, "failed to remove a thumbnail object");
    }
}

#[cfg(test)]
mod tests {
    use anticloud_core::model::{File, ScanStatus, Visibility};
    use sqlx::PgPool;

    use super::*;
    use crate::test_support::{NewFile, drop_bucket, insert_file, list_keys, put, test_ctx};

    /// A small opaque PNG.
    fn png() -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(4, 4, image::Rgba([10, 120, 200, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        image.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    async fn file_with(ctx: &Ctx, name: &str, mime: &str, bytes: &[u8], scan: Option<ScanStatus>) -> File {
        let key = put(&ctx.storage, bytes, mime).await;
        let id = insert_file(
            &ctx.db,
            &NewFile {
                owner_id: None,
                display_name: name,
                mime_type: mime,
                object_key: &key,
                size: i64::try_from(bytes.len()).unwrap(),
                scan_status: scan,
                visibility: Visibility::Private,
            },
        )
        .await;
        File::find(&ctx.db, &id).await.unwrap().unwrap()
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn renders_stores_and_attaches_then_replaces_the_old_thumbnail(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let renderer = Renderer::new(&ctx.config, ctx.storage.clone()).unwrap();
        let file = file_with(&ctx, "dot.png", "image/png", &png(), None).await;

        let first = generate_thumbnail(&ctx, &renderer, &file.id, false)
            .await
            .unwrap();
        let first_key = first["thumbnailKey"].as_str().unwrap().to_owned();
        assert!(first_key.starts_with("thumbs/"));
        let second = generate_thumbnail(&ctx, &renderer, &file.id, false)
            .await
            .unwrap();
        let second_key = second["thumbnailKey"].as_str().unwrap();

        let row = File::find(&ctx.db, &file.id).await.unwrap().unwrap();
        assert_eq!(row.thumbnail_key.as_deref(), Some(second_key));
        assert_eq!(list_keys(&ctx.storage, "thumbs/").await, [second_key]);
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_replaced_file_discards_the_stale_thumbnail(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let rendered = file_with(&ctx, "dot.png", "image/png", &png(), None).await;
        // The file is replaced while its thumbnail renders.
        sqlx::query!(
            r#"UPDATE file SET "objectKey" = 'files/test/replaced' WHERE id = $1"#,
            rendered.id
        )
        .execute(&ctx.db)
        .await
        .unwrap();

        assert_eq!(attach(&ctx, &rendered, b"webp bytes").await.unwrap(), None);
        let row = File::find(&ctx.db, &rendered.id).await.unwrap().unwrap();
        assert_eq!(row.thumbnail_key, None);
        assert_eq!(list_keys(&ctx.storage, "thumbs/").await, [] as [&str; 0]);
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn nothing_to_picture_marks_the_content_failed(db: PgPool) {
        let ctx = test_ctx(db, &[]).await;
        let renderer = Renderer::new(&ctx.config, ctx.storage.clone()).unwrap();
        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg"><image href="https://x.example/a.png"/></svg>"#;
        let file = file_with(&ctx, "tracker.svg", "image/svg+xml", svg, None).await;

        let result = generate_thumbnail(&ctx, &renderer, &file.id, false)
            .await
            .unwrap();
        assert_eq!(result, json!({ "thumbnailKey": null }));
        let row = File::find(&ctx.db, &file.id).await.unwrap().unwrap();
        assert!(row.thumbnail_failed_at.is_some());
        drop_bucket(&ctx.storage).await;
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn flagged_or_unscanned_content_is_left_alone(db: PgPool) {
        let ctx = test_ctx(db, &[("CLAMAV_HOST", "clamav")]).await;
        let renderer = Renderer::new(&ctx.config, ctx.storage.clone()).unwrap();
        for status in [ScanStatus::Infected, ScanStatus::Pending, ScanStatus::Failed] {
            let file = file_with(&ctx, "dot.png", "image/png", &png(), Some(status)).await;
            let result = generate_thumbnail(&ctx, &renderer, &file.id, true).await.unwrap();
            assert_eq!(result, json!({ "thumbnailKey": null }), "{status:?}");
            let row = File::find(&ctx.db, &file.id).await.unwrap().unwrap();
            assert_eq!(
                (row.thumbnail_key, row.thumbnail_failed_at),
                (None, None),
                "{status:?}"
            );
        }
        drop_bucket(&ctx.storage).await;
    }
}
