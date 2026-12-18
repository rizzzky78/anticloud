//! Text and Markdown: the first 40 lines × 80 columns of the file as a page, drawn like an SVG.
//! Binary content mislabelled as text, and blank files, produce nothing.

use anticloud_core::preview_kind::{TEXT_PREFIX_BYTES, text_page_for};
use anticloud_core::storage::ByteRange;

use super::{Rendered, Renderer, Source, svg};

/// Read the first 64 KiB and picture them.
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Option<Rendered>> {
    if source.size == 0 {
        return Ok(None);
    }
    let length = source.size.min(TEXT_PREFIX_BYTES);
    let range = ByteRange {
        start: 0,
        end: Some(length - 1),
    };
    let prefix = renderer.collect(&source.object_key, Some(range), length).await?;
    let Some(page) = text_page_for(&prefix) else {
        return Ok(None);
    };
    svg::rasterize(renderer, page.into_bytes())
        .await
        .map(|pixels| Some(Rendered::Pixels(pixels)))
}
