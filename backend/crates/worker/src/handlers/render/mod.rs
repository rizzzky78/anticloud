//! Preview renderers and the WebP thumbnail encoder (R10.3; port of `lib/thumbnail-renderers.ts`
//! and the sharp step of `lib/thumbnails.ts`).
//!
//! Each kind turns stored content into a bitmap: encoded bytes for raster sources (the original
//! image, or a PNG from `pdftoppm`/`ffmpeg`), or pixels for SVG and text pages, which resvg draws
//! directly at thumbnail size. [`Renderer::thumbnail`] then decodes, resizes into a
//! [`THUMB_SIZE`] box with Lanczos3 (`fit: inside`, never enlarging) and encodes lossy WebP at
//! quality 72. `None` means "nothing to picture", a final outcome; an `Err` is worth a retry.
//!
//! External tools run as `tokio::process::Command` with an args vector (never a shell),
//! `kill_on_drop`, the TS timeout and output cap. A missing binary disables only its kinds,
//! with one warning per kind per process. Decoding, resizing and encoding run in
//! `spawn_blocking`.

mod audio;
mod image;
mod office;
mod pdf;
mod svg;
mod text;
mod video;

use std::collections::HashSet;
use std::io::ErrorKind;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anticloud_core::config::Config;
use anticloud_core::preview_kind::{RenderKind, THUMB_SIZE};
use anticloud_core::storage::{ByteRange, Storage};
use anyhow::{Context, bail};
use fast_image_resize::{FilterType, ResizeAlg, ResizeOptions, Resizer};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;
use url::Url;

/// Largest image a decoder may open (sharp `limitInputPixels`).
const MAX_INPUT_PIXELS: u64 = 100_000_000;
/// WebP quality of every thumbnail.
const WEBP_QUALITY: f32 = 72.0;
/// Per-tool run time limit (`EXEC_TIMEOUT_MS`).
const EXEC_TIMEOUT: Duration = Duration::from_mins(1);
/// Largest stdout a tool may produce (`EXEC_MAX_BUFFER`).
const EXEC_MAX_BUFFER: usize = 20 * 1024 * 1024;
/// Stderr kept for an error message (the message keeps 500 characters of it).
const STDERR_KEEP: u64 = 64 * 1024;
/// Characters of stderr quoted in a tool error.
const STDERR_QUOTED: usize = 500;

/// What a renderer needs to know about the stored content.
#[derive(Debug, Clone)]
pub struct Source {
    /// Storage key of the content.
    pub object_key: String,
    /// Size of the stored object in bytes.
    pub size: u64,
    /// Validated office extension (`office_extension`), for office content only.
    pub office_extension: Option<&'static str>,
}

/// A renderer's output, before the shared resize and encode step.
pub enum Rendered {
    /// Encoded image bytes (any format the `image` crate decodes, PNG from the tools).
    Encoded(Vec<u8>),
    /// Pixels already at thumbnail size (SVG and text pages).
    Pixels(::image::RgbaImage),
}

/// Renders previews; build once per worker process (it caches the font database).
#[derive(Clone)]
pub struct Renderer {
    inner: Arc<Inner>,
}

struct Inner {
    storage: Storage,
    gotenberg_url: Option<Url>,
    http: reqwest::Client,
    fonts: usvg::FontdbResolver,
    ffmpeg: String,
    pdftoppm: String,
    /// Kinds whose missing tool was already reported.
    warned: Mutex<HashSet<RenderKind>>,
}

impl Renderer {
    /// A renderer for this deployment: system tools on `PATH`, system fonts (loaded on first
    /// use), Gotenberg when `GOTENBERG_URL` is set.
    pub fn new(config: &Config, storage: Storage) -> anyhow::Result<Self> {
        Self::with_tools(config.gotenberg_url.clone(), storage, "ffmpeg", "pdftoppm")
    }

    /// A renderer with explicit tool programs (tests use a missing one).
    pub fn with_tools(
        gotenberg_url: Option<Url>,
        storage: Storage,
        ffmpeg: &str,
        pdftoppm: &str,
    ) -> anyhow::Result<Self> {
        let http = reqwest::Client::builder()
            .build()
            .context("building the Gotenberg client")?;
        Ok(Self {
            inner: Arc::new(Inner {
                storage,
                gotenberg_url,
                http,
                fonts: usvg::FontdbResolver::system(),
                ffmpeg: ffmpeg.to_owned(),
                pdftoppm: pdftoppm.to_owned(),
                warned: Mutex::new(HashSet::new()),
            }),
        })
    }

    /// Render `source` as `kind` and encode the WebP thumbnail; `None` when there is nothing to
    /// picture.
    pub async fn thumbnail(&self, kind: RenderKind, source: &Source) -> anyhow::Result<Option<Vec<u8>>> {
        let Some(rendered) = self.render(kind, source).await? else {
            return Ok(None);
        };
        let decoded = match rendered {
            Rendered::Pixels(pixels) => ::image::DynamicImage::ImageRgba8(pixels),
            Rendered::Encoded(bytes) if kind == RenderKind::Image => {
                match image::decode_image(bytes, self).await? {
                    Some(decoded) => decoded,
                    None => return Ok(None),
                }
            }
            Rendered::Encoded(bytes) => blocking(move || decode(&bytes, false)).await??,
        };
        Ok(Some(blocking(move || encode_thumbnail(&decoded)).await??))
    }

    /// The renderer of `kind` (one module per kind).
    async fn render(&self, kind: RenderKind, source: &Source) -> anyhow::Result<Option<Rendered>> {
        match kind {
            RenderKind::Image => image::render(self, source).await.map(Some),
            RenderKind::Svg => svg::render(self, source).await,
            RenderKind::Pdf => pdf::render(self, source).await,
            RenderKind::Office => office::render(self, source).await,
            RenderKind::Video => video::render(self, source).await,
            RenderKind::Audio => audio::render(self, source).await,
            RenderKind::Text => text::render(self, source).await,
        }
    }

    /// Read a whole object (or a range of it), refusing more than `limit` bytes.
    async fn collect(&self, key: &str, range: Option<ByteRange>, limit: u64) -> anyhow::Result<Vec<u8>> {
        let body = self.inner.storage.get_stream(key, range).await?;
        read_limited(body.into_async_read(), limit).await
    }

    /// Copy an object into a local file, refusing more than `limit` bytes.
    async fn download_to(&self, key: &str, path: &std::path::Path, limit: u64) -> anyhow::Result<()> {
        let body = self.inner.storage.get_stream(key, None).await?;
        let mut reader = body.into_async_read().take(limit + 1);
        let mut file = tokio::fs::File::create(path).await?;
        let copied = tokio::io::copy(&mut reader, &mut file).await?;
        if copied > limit {
            bail!("Source too large for a preview");
        }
        Ok(())
    }

    /// Run a tool and return its stdout. A missing binary is `Ok(None)` and warns once per kind
    /// per process; a failure, a timeout or an oversized output is an error quoting stderr.
    async fn run(&self, program: &str, args: &[String], kind: RenderKind) -> anyhow::Result<Option<Vec<u8>>> {
        let mut child = match Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(child) => child,
            Err(err) if err.kind() == ErrorKind::NotFound => {
                self.warn_missing(program, kind);
                return Ok(None);
            }
            Err(err) => return Err(err).with_context(|| format!("{program} could not start")),
        };
        let (Some(mut stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
            bail!("{program} started without pipes");
        };
        let outcome = tokio::time::timeout(EXEC_TIMEOUT, async {
            let mut out = Vec::new();
            let mut err = Vec::new();
            tokio::try_join!(read_capped(&mut stdout, &mut out), async {
                stderr.take(STDERR_KEEP).read_to_end(&mut err).await
            },)?;
            let status = child.wait().await?;
            Ok::<_, std::io::Error>((status, out, err))
        })
        .await;
        // On a timeout or an error `child` is dropped on return, which kills the process.
        let (status, out, err) = match outcome {
            Ok(Ok(done)) => done,
            Ok(Err(io)) => bail!("{program} failed: {io}"),
            Err(_) => bail!("{program} failed (timed out)"),
        };
        if status.success() {
            return Ok(Some(out));
        }
        // ffmpeg quotes its input, a presigned storage URL; this text ends up in the job row.
        let mut detail = String::from_utf8_lossy(&err).into_owned();
        for url in args.iter().filter(|arg| arg.starts_with("http")) {
            detail = detail.replace(url.as_str(), "<source>");
        }
        let detail: String = detail.trim().chars().take(STDERR_QUOTED).collect();
        if detail.is_empty() {
            bail!("{program} failed");
        }
        bail!("{program} failed: {detail}");
    }

    /// Report a missing tool once per kind.
    fn warn_missing(&self, program: &str, kind: RenderKind) {
        let first = self
            .inner
            .warned
            .lock()
            .is_ok_and(|mut warned| warned.insert(kind));
        if first {
            tracing::warn!(
                program,
                ?kind,
                "tool is not installed; these previews are disabled"
            );
        }
    }
}

/// Read `reader` to the end, refusing more than `limit` bytes.
async fn read_limited(reader: impl AsyncRead + Unpin, limit: u64) -> anyhow::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(limit + 1).read_to_end(&mut bytes).await?;
    if bytes.len() as u64 > limit {
        bail!("Source too large for a preview");
    }
    Ok(bytes)
}

/// Read a tool's stdout into `out`, failing once it passes [`EXEC_MAX_BUFFER`] (the process is
/// then killed when its handle drops).
async fn read_capped(stdout: &mut (impl AsyncRead + Unpin), out: &mut Vec<u8>) -> std::io::Result<usize> {
    let read = stdout.take(EXEC_MAX_BUFFER as u64 + 1).read_to_end(out).await?;
    if out.len() > EXEC_MAX_BUFFER {
        return Err(std::io::Error::other("stdout exceeded the output limit"));
    }
    Ok(read)
}

/// A private temp directory, removed with everything in it when dropped.
// ponytail: the removal on drop is a short synchronous unlink on the async thread; move it to
// spawn_blocking if previews ever handle many concurrent large sources.
async fn temp_dir() -> anyhow::Result<tempfile::TempDir> {
    blocking(|| tempfile::Builder::new().prefix("anticloud-thumb-").tempdir())
        .await?
        .context("creating a temp directory")
}

/// A local path as a tool argument.
fn path_arg(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

/// Run CPU-bound work off the async threads.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> anyhow::Result<T> {
    tokio::task::spawn_blocking(work)
        .await
        .context("render task failed")
}

/// Decode encoded image bytes (first frame of animations), refusing more than
/// [`MAX_INPUT_PIXELS`]; `orient` applies the EXIF orientation (sharp `rotate()`).
fn decode(bytes: &[u8], orient: bool) -> Result<::image::DynamicImage, ::image::ImageError> {
    use ::image::{DynamicImage, ImageDecoder, ImageReader};
    let mut decoder = ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()?
        .into_decoder()?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > MAX_INPUT_PIXELS {
        return Err(::image::ImageError::Limits(
            ::image::error::LimitError::from_kind(::image::error::LimitErrorKind::DimensionError),
        ));
    }
    let orientation = if orient { decoder.orientation().ok() } else { None };
    let mut image = DynamicImage::from_decoder(decoder)?;
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    Ok(image)
}

/// Size that fits `width × height` inside the thumbnail box, never enlarging (sharp `fit:
/// inside`, `withoutEnlargement`).
fn fit_inside(width: u32, height: u32) -> (u32, u32) {
    if width <= THUMB_SIZE && height <= THUMB_SIZE {
        return (width.max(1), height.max(1));
    }
    let scale = |short: u32, long: u32| {
        let scaled = (u64::from(short) * u64::from(THUMB_SIZE) + u64::from(long) / 2) / u64::from(long);
        u32::try_from(scaled).unwrap_or(THUMB_SIZE).max(1)
    };
    if width >= height {
        (THUMB_SIZE, scale(height, width))
    } else {
        (scale(width, height), THUMB_SIZE)
    }
}

/// Resize into the thumbnail box (Lanczos3, alpha-aware) and encode lossy WebP.
fn encode_thumbnail(image: &::image::DynamicImage) -> anyhow::Result<Vec<u8>> {
    use ::image::DynamicImage;
    let has_alpha = image.color().has_alpha();
    let source = if has_alpha {
        DynamicImage::ImageRgba8(image.to_rgba8())
    } else {
        DynamicImage::ImageRgb8(image.to_rgb8())
    };
    let (width, height) = fit_inside(source.width(), source.height());
    let resized = if (width, height) == (source.width(), source.height()) {
        source
    } else {
        let mut target = DynamicImage::new(width, height, source.color());
        let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
        Resizer::new()
            .resize(&source, &mut target, &options)
            .context("resizing the thumbnail")?;
        target
    };
    let encoder = if has_alpha {
        webp::Encoder::from_rgba(resized.as_bytes(), width, height)
    } else {
        webp::Encoder::from_rgb(resized.as_bytes(), width, height)
    };
    let webp = encoder
        .encode_simple(false, WEBP_QUALITY)
        .map_err(|err| anyhow::anyhow!("WebP encoding failed: {err:?}"))?;
    Ok(webp.to_vec())
}

/// `-f image2pipe -c:v png pipe:1`: ffmpeg writes one PNG to stdout.
const PNG_TO_STDOUT: [&str; 5] = ["-f", "image2pipe", "-c:v", "png", "pipe:1"];

/// Owned tool arguments from string slices.
fn args<'a>(parts: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    parts.into_iter().map(str::to_owned).collect()
}

#[cfg(test)]
mod tests;
