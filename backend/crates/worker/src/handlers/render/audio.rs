//! Audio: embedded cover art, else a waveform of the first ten minutes.

use anticloud_core::preview_kind::{AUDIO_FORMATS, FFMPEG_BASE, RenderKind};

use super::video::MEDIA_URL_TTL;
use super::{PNG_TO_STDOUT, Rendered, Renderer, Source, args};

/// Cover art, else the waveform. A failed waveform is logged and pictures nothing (as in TS).
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Option<Rendered>> {
    let url = renderer
        .inner
        .storage
        .presign_get(&source.object_key, MEDIA_URL_TTL)
        .await?;
    let mut input = args(FFMPEG_BASE.iter().copied());
    input.extend(args(["-format_whitelist", AUDIO_FORMATS]));

    let mut cover = input.clone();
    cover.extend(args(["-i", &url, "-map", "0:v:0", "-frames:v", "1"]));
    cover.extend(args(PNG_TO_STDOUT));
    // No video stream to map is an error here: fall through to the waveform.
    match renderer
        .run(&renderer.inner.ffmpeg, &cover, RenderKind::Audio)
        .await
    {
        Ok(None) => return Ok(None),
        Ok(Some(png)) if !png.is_empty() => return Ok(Some(Rendered::Encoded(png))),
        Ok(Some(_)) | Err(_) => {}
    }

    let mut wave = input;
    wave.extend(args(["-t", "600", "-i", &url, "-filter_complex"]));
    wave.push("aformat=channel_layouts=mono,showwavespic=s=640x200:colors=#8a8f98".to_owned());
    wave.extend(args(["-frames:v", "1"]));
    wave.extend(args(PNG_TO_STDOUT));
    match renderer
        .run(&renderer.inner.ffmpeg, &wave, RenderKind::Audio)
        .await
    {
        Ok(png) => Ok(png.filter(|png| !png.is_empty()).map(Rendered::Encoded)),
        Err(err) => {
            tracing::warn!(object_key = %source.object_key, error = %err, "no waveform for audio preview");
            Ok(None)
        }
    }
}
