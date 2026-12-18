//! PDF: page 1 through `pdftoppm`, scaled to 640 px on its long side.

use std::path::Path;

use anticloud_core::preview_kind::RenderKind;

use super::{Rendered, Renderer, Source, args, path_arg, temp_dir};

/// Copy the PDF to a private temp directory and picture page 1.
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Option<Rendered>> {
    let dir = temp_dir().await?;
    let input = dir.path().join("input.pdf");
    let limit = RenderKind::Pdf.max_bytes().unwrap_or(u64::MAX);
    renderer.download_to(&source.object_key, &input, limit).await?;
    page_one(renderer, dir.path(), &input).await
}

/// Page 1 of a local PDF as PNG (`pdfFileToPng`); `None` when `pdftoppm` is missing.
pub(super) async fn page_one(
    renderer: &Renderer,
    dir: &Path,
    pdf: &Path,
) -> anyhow::Result<Option<Rendered>> {
    let out_base = dir.join("page");
    let mut command = args(["-f", "1", "-l", "1", "-singlefile", "-scale-to", "640", "-png"]);
    command.push(path_arg(pdf));
    command.push(path_arg(&out_base));
    if renderer
        .run(&renderer.inner.pdftoppm, &command, RenderKind::Pdf)
        .await?
        .is_none()
    {
        return Ok(None);
    }
    let png = tokio::fs::read(out_base.with_extension("png")).await?;
    Ok(Some(Rendered::Encoded(png)))
}
