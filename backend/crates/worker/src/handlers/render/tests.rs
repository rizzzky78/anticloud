//! R10.3 acceptance: a fixture corpus (one file per kind plus an EXIF-rotated JPEG, an animated
//! GIF, an SVG with an external `href` and a binary file labelled as text). Expected sizes are
//! what sharp produces for the same inputs (`fit: inside` 320, never enlarging), ±1 px.
//! Fixtures are generated here, so no binary files are committed.

use std::fmt::Write as _;
use std::io::Cursor;

use anticloud_core::preview_kind::{RenderKind, office_extension, render_kind_for};
use anticloud_core::storage::Storage;
use image::codecs::gif::GifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::{Delay, DynamicImage, Frame, GenericImageView, ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};
use sqlx::PgPool;

use super::{Renderer, Source};
use crate::test_support::{drop_bucket, put, test_ctx};

/// A fixture: content, MIME type, name, and the expected thumbnail size (`None` = no preview).
struct Fixture {
    name: &'static str,
    mime: &'static str,
    bytes: Vec<u8>,
    expected: Option<(u32, u32)>,
}

fn png(width: u32, height: u32) -> Vec<u8> {
    let image = RgbaImage::from_fn(width, height, |x, y| {
        Rgba([
            u8::try_from(x % 256).unwrap(),
            u8::try_from(y % 256).unwrap(),
            90,
            255,
        ])
    });
    let mut out = Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).unwrap();
    out.into_inner()
}

/// A 400×200 JPEG whose EXIF orientation (6 = rotate 90° clockwise) makes it 200×400.
fn exif_rotated_jpeg() -> Vec<u8> {
    let image = RgbImage::from_pixel(400, 200, Rgb([200, 80, 40]));
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&DynamicImage::ImageRgb8(image))
        .unwrap();
    // APP1 "Exif" with one IFD0 entry: Orientation (0x0112), SHORT, value 6.
    let app1: [u8; 36] = [
        0xFF, 0xE1, 0x00, 0x22, b'E', b'x', b'i', b'f', 0, 0, b'I', b'I', 0x2A, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00,
    ];
    let mut out = jpeg[..2].to_vec();
    out.extend_from_slice(&app1);
    out.extend_from_slice(&jpeg[2..]);
    out
}

fn animated_gif() -> Vec<u8> {
    let mut out = Vec::new();
    {
        let mut encoder = GifEncoder::new(&mut out);
        let frames = [Rgba([255, 0, 0, 255]), Rgba([0, 0, 255, 255])].map(|color| {
            Frame::from_parts(
                RgbaImage::from_pixel(100, 50, color),
                0,
                0,
                Delay::from_numer_denom_ms(100, 1),
            )
        });
        encoder.encode_frames(frames).unwrap();
    }
    out
}

/// A one-page 200×100 pt PDF with a correct cross-reference table.
fn minimal_pdf() -> Vec<u8> {
    let content = "0 0 1 rg 10 10 180 80 re f";
    let objects = [
        "<< /Type /Catalog /Pages 2 0 R >>".to_owned(),
        "<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_owned(),
        "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R >>".to_owned(),
        format!("<< /Length {} >>\nstream\n{content}\nendstream", content.len()),
    ];
    let mut pdf = String::from("%PDF-1.4\n");
    let mut offsets = Vec::new();
    for (i, body) in objects.iter().enumerate() {
        offsets.push(pdf.len());
        write!(pdf, "{} 0 obj\n{body}\nendobj\n", i + 1).unwrap();
    }
    let xref = pdf.len();
    write!(pdf, "xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).unwrap();
    for offset in offsets {
        writeln!(pdf, "{offset:010} 00000 n ").unwrap();
    }
    write!(
        pdf,
        "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
        objects.len() + 1
    )
    .unwrap();
    pdf.into_bytes()
}

/// Generate media with the local ffmpeg (`-f lavfi` sources).
async fn ffmpeg_fixture(source: &str, extension: &str) -> Vec<u8> {
    let dir = tempfile::tempdir().unwrap();
    let out = dir.path().join(format!("fixture.{extension}"));
    let status = tokio::process::Command::new("ffmpeg")
        .args([
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            source,
            "-y",
        ])
        .arg(&out)
        .status()
        .await
        .unwrap();
    assert!(status.success(), "ffmpeg could not generate {source}");
    tokio::fs::read(&out).await.unwrap()
}

async fn corpus() -> Vec<Fixture> {
    let fixture = |name, mime, bytes, expected| Fixture {
        name,
        mime,
        bytes,
        expected,
    };
    vec![
        fixture("wide.png", "image/png", png(800, 400), Some((320, 160))),
        fixture("rotated.jpg", "image/jpeg", exif_rotated_jpeg(), Some((160, 320))),
        fixture("animated.gif", "image/gif", animated_gif(), Some((100, 50))),
        fixture(
            "drawing.svg",
            "image/svg+xml",
            br##"<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"><rect width="640" height="320" fill="#36c"/><text x="20" y="160" font-size="40">Hi</text></svg>"##.to_vec(),
            Some((320, 160)),
        ),
        fixture(
            "tracker.svg",
            "image/svg+xml",
            br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="64" height="64"><image href="http://attacker.example/pixel.png" width="64" height="64"/></svg>"#.to_vec(),
            None,
        ),
        fixture("notes.txt", "text/plain", b"hello preview\n\tindented\n".to_vec(), Some((256, 320))),
        fixture(
            "mislabelled.txt",
            "text/plain",
            (0..4096u32).map(|i| if i % 5 == 0 { 0 } else { u8::try_from(i % 200).unwrap() + 30 }).collect(),
            None,
        ),
        fixture("page.pdf", "application/pdf", minimal_pdf(), Some((320, 160))),
        fixture(
            "clip.mp4",
            "video/mp4",
            ffmpeg_fixture("testsrc=duration=2:size=640x360:rate=10", "mp4").await,
            Some((320, 180)),
        ),
        fixture(
            "tone.wav",
            "audio/wav",
            ffmpeg_fixture("sine=frequency=440:duration=2", "wav").await,
            Some((320, 100)),
        ),
    ]
}

/// Store `fixture` and run the full render + encode pipeline on it.
async fn thumbnail(renderer: &Renderer, storage: &Storage, fixture: &Fixture) -> Option<(u32, u32)> {
    let kind = render_kind_for(fixture.mime, fixture.name).unwrap();
    let source = Source {
        object_key: put(storage, &fixture.bytes, fixture.mime).await,
        size: fixture.bytes.len() as u64,
        office_extension: office_extension(fixture.mime, fixture.name),
    };
    let webp = renderer.thumbnail(kind, &source).await.unwrap()?;
    let decoded = image::load_from_memory_with_format(&webp, ImageFormat::WebP).unwrap();
    Some(decoded.dimensions())
}

fn close_to(actual: (u32, u32), expected: (u32, u32)) -> bool {
    actual.0.abs_diff(expected.0) <= 1 && actual.1.abs_diff(expected.1) <= 1
}

#[sqlx::test(migrations = false)]
async fn the_corpus_matches_sharp_dimensions(db: PgPool) {
    let ctx = test_ctx(db, &[]).await;
    let renderer = Renderer::new(&ctx.config, ctx.storage.clone()).unwrap();
    for fixture in corpus().await {
        let actual = thumbnail(&renderer, &ctx.storage, &fixture).await;
        match (actual, fixture.expected) {
            (Some(actual), Some(expected)) => {
                assert!(
                    close_to(actual, expected),
                    "{}: {actual:?} vs {expected:?}",
                    fixture.name
                );
            }
            (actual, expected) => assert_eq!(actual, expected, "{}", fixture.name),
        }
    }
    drop_bucket(&ctx.storage).await;
}

#[sqlx::test(migrations = false)]
async fn a_missing_ffmpeg_disables_only_audio_and_video(db: PgPool) {
    let ctx = test_ctx(db, &[]).await;
    let renderer =
        Renderer::with_tools(None, ctx.storage.clone(), "ffmpeg-not-installed", "pdftoppm").unwrap();
    for fixture in corpus().await {
        let kind = render_kind_for(fixture.mime, fixture.name).unwrap();
        let actual = thumbnail(&renderer, &ctx.storage, &fixture).await;
        if matches!(kind, RenderKind::Video | RenderKind::Audio) {
            assert_eq!(actual, None, "{}", fixture.name);
        } else {
            assert_eq!(actual.is_some(), fixture.expected.is_some(), "{}", fixture.name);
        }
    }
    drop_bucket(&ctx.storage).await;
}

#[sqlx::test(migrations = false)]
async fn office_documents_need_gotenberg(db: PgPool) {
    let ctx = test_ctx(db, &[]).await;
    let renderer = Renderer::new(&ctx.config, ctx.storage.clone()).unwrap();
    let docx = Fixture {
        name: "report.docx",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        bytes: b"PK not really a document".to_vec(),
        expected: None,
    };
    assert_eq!(thumbnail(&renderer, &ctx.storage, &docx).await, None);
    drop_bucket(&ctx.storage).await;
}

#[sqlx::test(migrations = false)]
async fn sources_over_the_kind_cap_are_refused(db: PgPool) {
    let ctx = test_ctx(db, &[]).await;
    let renderer = Renderer::new(&ctx.config, ctx.storage.clone()).unwrap();
    let limit = RenderKind::Svg.max_bytes().unwrap();
    let huge = vec![b' '; usize::try_from(limit).unwrap() + 1];
    let source = Source {
        object_key: put(&ctx.storage, &huge, "image/svg+xml").await,
        size: limit + 1,
        office_extension: None,
    };
    let err = renderer.thumbnail(RenderKind::Svg, &source).await.unwrap_err();
    assert_eq!(err.to_string(), "Source too large for a preview");
    drop_bucket(&ctx.storage).await;
}

#[sqlx::test(migrations = "../../migrations")]
async fn tool_errors_never_quote_the_presigned_url(db: PgPool) {
    let ctx = test_ctx(db, &[]).await;
    let renderer = Renderer::with_tools(None, ctx.storage.clone(), "ffmpeg", "pdftoppm").unwrap();
    let url = "http://minio:9000/b/k?X-Amz-Signature=abc";
    let args = ["-c", "echo \"$0: Invalid data\" >&2; exit 1", url].map(str::to_owned);
    let err = renderer.run("sh", &args, RenderKind::Video).await.unwrap_err();
    assert_eq!(err.to_string(), "sh failed: <source>: Invalid data");
    drop_bucket(&ctx.storage).await;
}
