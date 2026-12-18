//! Profile pictures (`app/api/account/avatar`). Every upload is decoded and re-encoded to a
//! 256×256 WebP, which strips metadata and anything embedded in the original bytes.

use std::io::Cursor;

use chrono::Utc;
use image::imageops::FilterType;
use image::{DynamicImage, ImageDecoder, ImageReader, Limits};

use crate::audit::{AuditAction, AuditEntry, AuditTarget, record};
use crate::auth_bridge::AuthBridge;
use crate::ctx::Ctx;
use crate::error::{AppError, AppErrorCode, AppResult};
use crate::model::User;
use crate::rate_limit::{RateLimit, check_rate_limit};
use crate::storage::{KeyPrefix, build_object_key};

/// Largest accepted avatar upload (5 MiB).
pub const AVATAR_MAX_BYTES: usize = 5 * 1024 * 1024;
/// Avatar changes per user: 10 per 10 minutes.
const AVATAR_RATE_LIMIT: RateLimit = RateLimit {
    max: 10,
    window_seconds: 600,
};
/// Accepted upload types. AVIF is listed like in TS, but the `image` build has no AVIF decoder,
/// so AVIF uploads are answered "not a valid image".
// ponytail: enable an AVIF decoder (dav1d) if users actually upload AVIF avatars.
const ACCEPTED: [&str; 5] = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"];
/// Output edge length in pixels.
const AVATAR_SIZE: u32 = 256;
/// Same cap as sharp's `limitInputPixels`.
const MAX_INPUT_PIXELS: u64 = 50_000_000;
/// WebP quality (sharp's `quality: 82`).
const WEBP_QUALITY: f32 = 82.0;

fn too_large() -> AppError {
    AppError::bad_request("Image must be 5 MB or smaller")
}

/// The checks that run before the body is read: rate limit, type and declared length.
pub async fn check_avatar_request(
    ctx: &Ctx,
    user_id: &str,
    content_type: Option<&str>,
    content_length: Option<&str>,
) -> AppResult<()> {
    let limit = check_rate_limit(&ctx.redis, &format!("avatar:{user_id}"), AVATAR_RATE_LIMIT).await?;
    if !limit.allowed {
        return Err(AppError::new(
            AppErrorCode::RateLimited,
            "Too many avatar changes",
        ));
    }
    let base = content_type
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !ACCEPTED.contains(&base.as_str()) {
        return Err(AppError::bad_request("Use a PNG, JPEG, WebP, GIF or AVIF image"));
    }
    let declared = content_length
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(0);
    if declared > AVATAR_MAX_BYTES as u64 {
        return Err(too_large());
    }
    Ok(())
}

/// Store a new avatar from the raw upload and return the user's new `image` URL. The previous
/// avatar object is removed, and the user's sessions are refreshed through the auth bridge
/// (the session snapshot carries `image`).
pub async fn set_avatar(ctx: &Ctx, user_id: &str, body: Vec<u8>) -> AppResult<String> {
    if body.is_empty() {
        return Err(AppError::bad_request("Image is empty"));
    }
    if body.len() > AVATAR_MAX_BYTES {
        return Err(too_large());
    }
    let avatar = tokio::task::spawn_blocking(move || reencode(&body))
        .await
        .map_err(AppError::internal)?
        .ok_or_else(|| AppError::bad_request("That file is not a valid image"))?;

    let object = build_object_key(None, KeyPrefix::Avatar, None);
    let len = avatar.len() as u64;
    ctx.storage
        .put_stream(&object.key, &avatar[..], Some(len), "image/webp")
        .await?;
    let previous = User::find(&ctx.db, user_id).await?.and_then(|u| u.avatar_key);
    let image = format!("/api/avatars/{user_id}?v={}", Utc::now().timestamp_millis());
    sqlx::query!(
        r#"UPDATE "user" SET "avatarKey" = $2, image = $3, "updatedAt" = $4 WHERE id = $1"#,
        user_id,
        object.key,
        image,
        Utc::now().naive_utc(),
    )
    .execute(&ctx.db)
    .await?;
    finish(ctx, user_id, previous, AuditAction::AccountAvatarUpdate).await?;
    Ok(image)
}

/// Remove the avatar (`image` and `avatarKey` cleared).
pub async fn clear_avatar(ctx: &Ctx, user_id: &str) -> AppResult<()> {
    let previous = User::find(&ctx.db, user_id).await?.and_then(|u| u.avatar_key);
    sqlx::query!(
        r#"UPDATE "user" SET "avatarKey" = NULL, image = NULL, "updatedAt" = $2 WHERE id = $1"#,
        user_id,
        Utc::now().naive_utc(),
    )
    .execute(&ctx.db)
    .await?;
    finish(ctx, user_id, previous, AuditAction::AccountAvatarRemove).await
}

/// Shared tail: drop the old object, refresh sessions, audit.
async fn finish(ctx: &Ctx, user_id: &str, previous: Option<String>, action: AuditAction) -> AppResult<()> {
    if let Some(previous) = previous
        && let Err(err) = ctx.storage.remove(&previous).await
    {
        tracing::warn!(error = ?err.source_error(), "failed to remove previous avatar");
    }
    AuthBridge::from_config(&ctx.config)?
        .refresh_sessions(user_id)
        .await?;
    let entry = AuditEntry::new(action)
        .actor(user_id)
        .target(AuditTarget::User, user_id);
    record(&ctx.db, entry).await;
    Ok(())
}

/// Decode (first frame, EXIF orientation applied), crop to a 256×256 cover and encode as
/// WebP. `None` for anything that is not a decodable image within the pixel cap. CPU-bound:
/// runs on the blocking pool.
fn reencode(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut reader = ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = Limits::default();
    limits.max_alloc = Some(512 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_INPUT_PIXELS {
        return None;
    }
    let orientation = decoder.orientation().ok()?;
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    image.apply_orientation(orientation);
    let rgba = image
        .resize_to_fill(AVATAR_SIZE, AVATAR_SIZE, FilterType::Lanczos3)
        .to_rgba8();
    let encoded = webp::Encoder::from_rgba(rgba.as_raw(), rgba.width(), rgba.height()).encode(WEBP_QUALITY);
    Some(encoded.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, RgbaImage};

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Cursor::new(Vec::new());
        RgbaImage::from_pixel(width, height, image::Rgba([200, 30, 60, 255]))
            .write_to(&mut out, ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn reencodes_to_a_256_webp() {
        let webp = reencode(&png(640, 300)).unwrap();
        assert_eq!(&webp[..4], b"RIFF");
        assert_eq!(&webp[8..12], b"WEBP");
        let decoded = image::load_from_memory_with_format(&webp, ImageFormat::WebP).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (256, 256));
    }

    #[test]
    fn rejects_non_images() {
        assert!(reencode(b"not an image at all").is_none());
        assert!(reencode(&png(4, 4)[..20]).is_none());
    }
}
