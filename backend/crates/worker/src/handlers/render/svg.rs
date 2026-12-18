//! SVG: only self-contained documents (no external `href`, `url()`, entity or `@import`), drawn
//! by resvg straight at thumbnail size, with system fonts and no resource loading at all.

use anticloud_core::preview_kind::{RenderKind, svg_is_self_contained};
use anyhow::Context;
use image::{Rgba, RgbaImage};
use resvg::tiny_skia::{Pixmap, Transform};

use super::{Rendered, Renderer, Source, blocking, fit_inside};

/// Read and rasterise a self-contained SVG; `None` for one that references anything outside
/// itself.
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Option<Rendered>> {
    let limit = RenderKind::Svg.max_bytes().unwrap_or(u64::MAX);
    let bytes = renderer.collect(&source.object_key, None, limit).await?;
    if !svg_is_self_contained(&String::from_utf8_lossy(&bytes)) {
        return Ok(None);
    }
    rasterize(renderer, bytes)
        .await
        .map(|pixels| Some(Rendered::Pixels(pixels)))
}

/// Draw an SVG document at its thumbnail size (96 dpi, like sharp's `density: 96`).
pub(super) async fn rasterize(renderer: &Renderer, svg: Vec<u8>) -> anyhow::Result<RgbaImage> {
    let renderer = renderer.clone();
    blocking(move || draw(&renderer.inner.fonts, &svg)).await?
}

fn draw(fonts: &usvg::FontdbResolver, svg: &[u8]) -> anyhow::Result<RgbaImage> {
    let resolvers = usvg::Resolvers {
        image_href: usvg::ImageHrefResolver {
            resolve_data: usvg::ImageHrefResolver::default_data_resolver(),
            // Never load files or URLs, whatever the self-containment check let through.
            resolve_string: Box::new(|_, _, _| None),
        },
        font: fonts,
    };
    let tree = usvg::Tree::from_data(svg, &usvg::Options::default(), &resolvers).context("invalid SVG")?;
    let size = tree.size();
    let natural = size.to_int_size();
    let (width, height) = fit_inside(natural.width(), natural.height());
    let mut pixmap = Pixmap::new(width, height).context("empty SVG canvas")?;
    let transform = Transform::from_scale(small(width) / size.width(), small(height) / size.height());
    resvg::render(&tree, transform, &mut pixmap.as_mut());

    // tiny-skia stores premultiplied alpha; the encoder expects straight alpha.
    let mut pixels = RgbaImage::new(width, height);
    for (target, source) in pixels.pixels_mut().zip(pixmap.pixels()) {
        let color = source.demultiply();
        *target = Rgba([color.red(), color.green(), color.blue(), color.alpha()]);
    }
    Ok(pixels)
}

/// A thumbnail dimension (at most a few hundred pixels) as `f32`.
fn small(value: u32) -> f32 {
    f32::from(u16::try_from(value).unwrap_or(u16::MAX))
}
