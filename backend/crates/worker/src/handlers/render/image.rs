//! Raster images: the original bytes go to the shared decode step with their EXIF orientation
//! applied (sharp `rotate()`). Formats the `image` crate cannot decode (AVIF, HEIC) fall back to
//! one ffmpeg frame.

use anticloud_core::preview_kind::{RenderKind, VIDEO_FORMATS};
use image::{DynamicImage, ImageError};

use super::{PNG_TO_STDOUT, Rendered, Renderer, Source, args, blocking, decode, path_arg, temp_dir};

/// Read the image (at most the image cap).
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Rendered> {
    let limit = RenderKind::Image.max_bytes().unwrap_or(u64::MAX);
    Ok(Rendered::Encoded(
        renderer.collect(&source.object_key, None, limit).await?,
    ))
}

/// Decode an image with its orientation; `None` when only ffmpeg could read it and ffmpeg is
/// missing.
pub(super) async fn decode_image(
    bytes: Vec<u8>,
    renderer: &Renderer,
) -> anyhow::Result<Option<DynamicImage>> {
    let (bytes, decoded) = blocking(move || {
        let decoded = decode(&bytes, true);
        (bytes, decoded)
    })
    .await?;
    match decoded {
        Ok(image) => Ok(Some(image)),
        Err(ImageError::Unsupported(_)) => {
            let Some(png) = ffmpeg_frame(renderer, &bytes).await? else {
                return Ok(None);
            };
            Ok(Some(blocking(move || decode(&png, false)).await??))
        }
        Err(err) => Err(err.into()),
    }
}

/// The first frame of a local copy as PNG; only the ISO-BMFF demuxers AVIF/HEIC need.
async fn ffmpeg_frame(renderer: &Renderer, bytes: &[u8]) -> anyhow::Result<Option<Vec<u8>>> {
    let dir = temp_dir().await?;
    let input = dir.path().join("input");
    tokio::fs::write(&input, bytes).await?;
    let mut command = args([
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        VIDEO_FORMATS,
        "-i",
    ]);
    command.push(path_arg(&input));
    command.extend(args(["-frames:v", "1"]));
    command.extend(args(PNG_TO_STDOUT));
    let frame = renderer
        .run(&renderer.inner.ffmpeg, &command, RenderKind::Image)
        .await?;
    Ok(frame.filter(|png| !png.is_empty()))
}
