//! Video: a representative frame near 1 s, read by ffmpeg from a short-lived presigned URL.

use std::time::Duration;

use anticloud_core::preview_kind::{FFMPEG_BASE, RenderKind, VIDEO_FORMATS};

use super::{PNG_TO_STDOUT, Rendered, Renderer, Source, args};

/// Lifetime of the URL ffmpeg reads the media from (`MEDIA_URL_TTL_SECONDS`).
pub(super) const MEDIA_URL_TTL: Duration = Duration::from_mins(5);

/// A frame near 1 s; clips shorter than that retry from the first frame.
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Option<Rendered>> {
    let url = renderer
        .inner
        .storage
        .presign_get(&source.object_key, MEDIA_URL_TTL)
        .await?;
    let Some(first) = frame_at(renderer, &url, "1").await? else {
        return Ok(None);
    };
    if !first.is_empty() {
        return Ok(Some(Rendered::Encoded(first)));
    }
    let retry = frame_at(renderer, &url, "0").await?;
    Ok(retry.filter(|png| !png.is_empty()).map(Rendered::Encoded))
}

async fn frame_at(renderer: &Renderer, url: &str, seek: &str) -> anyhow::Result<Option<Vec<u8>>> {
    let mut command = args(FFMPEG_BASE.iter().copied());
    command.extend(args(["-format_whitelist", VIDEO_FORMATS, "-ss", seek, "-i", url]));
    command.extend(args(["-frames:v", "1", "-vf", "thumbnail=30,scale=640:-2"]));
    command.extend(args(PNG_TO_STDOUT));
    renderer
        .run(&renderer.inner.ffmpeg, &command, RenderKind::Video)
        .await
}
