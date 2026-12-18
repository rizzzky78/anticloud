//! Upload MIME verification by magic bytes (W1-D/R4.1; port of `lib/file-sniff.ts`).
//!
//! Only the types `content_headers` renders inline (raster images and PDF) are verified:
//! everything else is served as a download or as `text/plain` under a sandbox CSP, so its
//! declared type cannot cause harm. Audio and video are not sniffed; they render only in
//! media elements, under `nosniff` and a sandbox CSP.
//!
//! The signatures are hand-written rather than taken from `infer` on purpose: TS accepts a
//! PDF header anywhere in the first 1024 bytes and an AVIF brand anywhere in bytes 8..64,
//! which `infer` does not, and parity decides which uploads are accepted.

use crate::error::AppError;

/// Leading bytes the upload routes buffer for sniffing (the PDF rule reads up to 1024).
pub const SNIFF_HEAD_BYTES: usize = 4096;

/// `b[start..end]`, clamped to the buffer like `Buffer.subarray`.
fn window(b: &[u8], start: usize, end: usize) -> &[u8] {
    b.get(start..end.min(b.len())).unwrap_or_default()
}

/// Whether `needle` occurs in `haystack`.
fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// A verified type and the test its leading bytes must pass.
type Signature = (&'static str, fn(&[u8]) -> bool);

/// Signatures in TS order: the first match wins.
const SIGNATURES: [Signature; 8] = [
    ("image/png", |b| {
        b.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    }),
    ("image/jpeg", |b| b.starts_with(&[0xff, 0xd8, 0xff])),
    ("image/gif", |b| {
        b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")
    }),
    ("image/webp", |b| {
        b.starts_with(b"RIFF") && window(b, 8, 12) == b"WEBP"
    }),
    /* ISO-BMFF: an `ftyp` box whose major or compatible brands include AVIF. */
    ("image/avif", |b| {
        window(b, 4, 8) == b"ftyp"
            && (contains(window(b, 8, 64), b"avif") || contains(window(b, 8, 64), b"avis"))
    }),
    ("image/bmp", |b| b.starts_with(b"BM")),
    ("image/x-icon", |b| b.starts_with(&[0x00, 0x00, 0x01, 0x00])),
    /* Readers accept a PDF header anywhere in the first 1024 bytes. */
    ("application/pdf", |b| contains(window(b, 0, 1024), b"%PDF-")),
];

/// The inline-rendered type each verified extension claims.
const EXTENSION_TYPES: [(&str, &str); 9] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("avif", "image/avif"),
    ("bmp", "image/bmp"),
    ("ico", "image/x-icon"),
    ("pdf", "application/pdf"),
];

/// Whether `mime` is one of the verified (inline-rendered) types, compared exactly.
fn is_verified(mime: &str) -> bool {
    SIGNATURES.iter().any(|(verified, _)| *verified == mime)
}

/// The inline-rendered type a file name's extension claims, or `None`.
///
/// Passing it to [`resolve_upload_mime`] as the declared type makes `x.pdf` or `x.png`
/// prove its content, whatever Content-Type the client sent (share-link drops).
#[must_use]
pub fn mime_for_extension(name: &str) -> Option<&'static str> {
    let dot = name.rfind('.').filter(|dot| *dot > 0)?;
    let ext = name[dot + 1..].to_lowercase();
    EXTENSION_TYPES
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, mime)| *mime)
}

/// The verified type the content's leading bytes prove, or `None`.
#[must_use]
pub fn sniff_mime(head: &[u8]) -> Option<&'static str> {
    SIGNATURES
        .iter()
        .find(|(_, matches)| matches(head))
        .map(|(mime, _)| *mime)
}

/// Check an upload's leading bytes against its declared MIME type and return the type to
/// store:
/// - a declared inline type (or `application/octet-stream`) whose bytes match a signature
///   → that signature's type (fixes wrong labels);
/// - a declared inline type the bytes do not match → `BAD_REQUEST`, so nothing is ever
///   served inline under a type it does not have;
/// - anything else → the declared type, untouched (parameters included).
pub fn resolve_upload_mime<'a>(declared: &'a str, head: &[u8]) -> Result<&'a str, AppError> {
    let inline = is_verified(declared);
    if !inline && declared != "application/octet-stream" {
        return Ok(declared);
    }
    if let Some(sniffed) = sniff_mime(head) {
        return Ok(sniffed);
    }
    if inline {
        return Err(AppError::bad_request(
            "The file's content does not match its type",
        ));
    }
    Ok(declared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppErrorCode;

    const PNG: &[u8] = &[
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ];
    const JPEG: &[u8] = &[0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10];
    const GIF87: &[u8] = b"GIF87a\x01\x00";
    const GIF89: &[u8] = b"GIF89a\x01\x00";
    const WEBP: &[u8] = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
    const AVIF: &[u8] = b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00mif1miaf";
    const AVIF_COMPAT: &[u8] = b"\x00\x00\x00\x20ftypmif1\x00\x00\x00\x00mif1avismiaf";
    const BMP: &[u8] = b"BM\x00\x00";
    const ICO: &[u8] = &[0x00, 0x00, 0x01, 0x00, 0x01, 0x00];
    const PDF: &[u8] = b"%PDF-1.7\n";
    const HTML: &[u8] = b"<!doctype html><script>alert(1)</script>";
    const MP4: &[u8] = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00isommp42";

    fn padded_pdf(spaces: usize) -> Vec<u8> {
        let mut out = vec![b' '; spaces];
        out.extend_from_slice(b"%PDF-1.4");
        out
    }

    #[test]
    fn detects_signatures() {
        let pdf_late = padded_pdf(1000);
        let cases: &[(&[u8], &str)] = &[
            (PNG, "image/png"),
            (JPEG, "image/jpeg"),
            (GIF87, "image/gif"),
            (GIF89, "image/gif"),
            (WEBP, "image/webp"),
            (AVIF, "image/avif"),
            (AVIF_COMPAT, "image/avif"),
            (BMP, "image/bmp"),
            (ICO, "image/x-icon"),
            (PDF, "application/pdf"),
            (&pdf_late, "application/pdf"),
        ];
        for (head, mime) in cases {
            assert_eq!(sniff_mime(head), Some(*mime), "{mime}");
        }
    }

    #[test]
    fn rejects_non_matches() {
        let pdf_too_late = padded_pdf(1020);
        let cases: &[&[u8]] = &[
            b"",
            HTML,
            MP4,
            &PNG[..7],
            &[0xff, 0xd8],
            b"RIFF\x00\x00\x00\x00WAVE",
            &pdf_too_late,
            b"GIF88a",
        ];
        for head in cases {
            assert_eq!(sniff_mime(head), None, "{head:?}");
        }
    }

    #[test]
    fn extension_types() {
        for (name, mime) in [
            ("photo.png", "image/png"),
            ("photo.PNG", "image/png"),
            ("a.jpg", "image/jpeg"),
            ("a.JpEg", "image/jpeg"),
            ("a.gif", "image/gif"),
            ("a.webp", "image/webp"),
            ("a.avif", "image/avif"),
            ("a.bmp", "image/bmp"),
            ("favicon.ico", "image/x-icon"),
            ("doc.final.pdf", "application/pdf"),
        ] {
            assert_eq!(mime_for_extension(name), Some(mime), "{name}");
        }
        for name in [
            "noext",
            ".png",
            "trailing.",
            "image.svg",
            "page.html",
            "video.mp4",
            "png",
            "",
            "archive.png.exe",
        ] {
            assert_eq!(mime_for_extension(name), None, "{name:?}");
        }
    }

    #[test]
    fn resolves_upload_types() {
        assert_eq!(resolve_upload_mime("image/png", PNG).unwrap(), "image/png");
        assert_eq!(resolve_upload_mime("image/png", JPEG).unwrap(), "image/jpeg");
        assert_eq!(resolve_upload_mime("image/jpeg", PDF).unwrap(), "application/pdf");
        assert_eq!(
            resolve_upload_mime("application/octet-stream", GIF89).unwrap(),
            "image/gif"
        );
        assert_eq!(
            resolve_upload_mime("application/octet-stream", HTML).unwrap(),
            "application/octet-stream"
        );
        for (declared, head) in [
            ("text/html", PNG),
            ("image/svg+xml", PNG),
            ("video/mp4", MP4),
            ("text/plain", &b""[..]),
        ] {
            assert_eq!(resolve_upload_mime(declared, head).unwrap(), declared);
        }
        assert_eq!(
            resolve_upload_mime("image/png; charset=binary", HTML).unwrap(),
            "image/png; charset=binary"
        );
    }

    #[test]
    fn rejects_mismatched_inline_types() {
        for (declared, head) in [
            ("image/png", HTML),
            ("application/pdf", &b"hello world"[..]),
            ("image/x-icon", &b""[..]),
        ] {
            let err = resolve_upload_mime(declared, head).unwrap_err();
            assert_eq!(err.code(), AppErrorCode::BadRequest);
            assert_eq!(err.status(), 400);
            assert_eq!(err.message(), "The file's content does not match its type");
        }
    }
}
