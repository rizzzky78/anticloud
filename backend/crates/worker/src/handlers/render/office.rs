//! Office documents: page 1 converted by Gotenberg (`LibreOffice` in its own container), then
//! pictured like a PDF. Nothing is rendered without `GOTENBERG_URL`.

use std::time::Duration;

use anticloud_core::preview_kind::RenderKind;
use anyhow::bail;
use reqwest::multipart::{Form, Part};

use super::{Rendered, Renderer, Source, pdf, temp_dir};

/// How long Gotenberg may take for one conversion (`GOTENBERG_TIMEOUT_MS`).
const GOTENBERG_TIMEOUT: Duration = Duration::from_mins(2);

/// Convert page 1 and picture it. The upload is named `input.<ext>` from the validated
/// extension, never the user's file name. A 4xx answer (corrupt or unsupported document) is a
/// final `None`; a 5xx is an error worth a retry.
pub(super) async fn render(renderer: &Renderer, source: &Source) -> anyhow::Result<Option<Rendered>> {
    let (Some(base), Some(ext)) = (&renderer.inner.gotenberg_url, source.office_extension) else {
        return Ok(None);
    };
    let endpoint = format!(
        "{}/forms/libreoffice/convert",
        base.as_str().trim_end_matches('/')
    );

    let dir = temp_dir().await?;
    let name = format!("input.{ext}");
    let input = dir.path().join(&name);
    let limit = RenderKind::Office.max_bytes().unwrap_or(u64::MAX);
    renderer.download_to(&source.object_key, &input, limit).await?;

    let file = tokio::fs::File::open(&input).await?;
    let length = file.metadata().await?.len();
    let part = Part::stream_with_length(reqwest::Body::from(file), length).file_name(name);
    let form = Form::new().part("files", part).text("nativePageRanges", "1-1");
    let response = renderer
        .inner
        .http
        .post(endpoint)
        .multipart(form)
        .timeout(GOTENBERG_TIMEOUT)
        .send()
        .await?;
    let status = response.status();
    if status.is_client_error() {
        return Ok(None);
    }
    if !status.is_success() {
        bail!("Gotenberg responded {}", status.as_u16());
    }

    let converted = dir.path().join("converted.pdf");
    tokio::fs::write(&converted, response.bytes().await?).await?;
    pdf::page_one(renderer, dir.path(), &converted).await
}
