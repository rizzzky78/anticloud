//! Safe response headers for user content (W1-D; port of `lib/content-headers.ts`).
//!
//! Uploaded content is untrusted: its MIME type comes from the uploading client. Serving
//! `text/html` or `image/svg+xml` inline on the app origin would let an upload run script
//! with the viewer's session (stored XSS). Rules:
//! - raster images, audio, video and PDF render inline;
//! - text-like types render inline but always as `text/plain`;
//! - SVG is always an attachment (`<img>` previews still render it, without script);
//! - everything else downloads as `application/octet-stream`;
//! - `nosniff` everywhere, plus a sandbox CSP on everything but PDF.
//!
//! The decision is plain data; the api crate turns it into `http` headers.

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};

use crate::paths::base_mime_type;

/// Sandbox CSP for every non-PDF response.
const SANDBOX: &str = "sandbox; default-src 'none'";
/// SVG CSP: sandboxed, inline styles and `data:` images only.
const SVG_CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
/// Type every download and unknown type is served as.
const OCTET_STREAM: &str = "application/octet-stream";

/// Raster images browsers decode safely.
const INLINE_IMAGE_TYPES: [&str; 7] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/bmp",
    "image/x-icon",
];

/// Non-`text/*` types previewed as plain text.
const TEXT_LIKE_TYPES: [&str; 8] = [
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-sh",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/sql",
];

/// Characters JavaScript's `encodeURIComponent` leaves as they are.
const URI_COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'!')
    .remove(b'~')
    .remove(b'*')
    .remove(b'\'')
    .remove(b'(')
    .remove(b')');

/// Whether a type is previewed as plain text (`text/*` or a known text-like type).
#[must_use]
pub fn is_text_like(mime_type: &str) -> bool {
    let t = base_mime_type(mime_type);
    t.starts_with("text/") || TEXT_LIKE_TYPES.contains(&t.as_str())
}

/// `Content-Disposition` kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Disposition {
    /// Render in the browser.
    Inline,
    /// Download.
    Attachment,
}

impl Disposition {
    /// Header token.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Inline => "inline",
            Self::Attachment => "attachment",
        }
    }
}

/// `Content-Disposition` value: an ASCII fallback name for old clients plus the RFC 5987
/// UTF-8 name. Every non-printable or non-ASCII UTF-16 unit, `"` and `\` become `_` in the
/// fallback, so no header injection gets through.
#[must_use]
pub fn content_disposition(kind: Disposition, filename: &str) -> String {
    let mut ascii = String::with_capacity(filename.len());
    for c in filename.chars() {
        match c {
            '"' | '\\' => ascii.push('_'),
            ' '..='~' => ascii.push(c),
            _ => (0..c.len_utf16()).for_each(|_| ascii.push('_')),
        }
    }
    format!(
        "{}; filename=\"{ascii}\"; filename*=UTF-8''{}",
        kind.as_str(),
        utf8_percent_encode(filename, URI_COMPONENT)
    )
}

/// Headers for serving one piece of user content (`safeContentHeaders` in TS).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContentHeaders {
    /// `Content-Type`.
    pub content_type: String,
    /// `Content-Disposition`.
    pub content_disposition: String,
    /// `Content-Security-Policy`, absent only for inline PDF.
    pub content_security_policy: Option<&'static str>,
}

impl ContentHeaders {
    /// `X-Content-Type-Options`, sent on every content response.
    pub const X_CONTENT_TYPE_OPTIONS: &'static str = "nosniff";

    /// Decide the headers for `mime_type` / `filename`. `force_download` (`?download=1`)
    /// serves an octet-stream attachment whatever the type.
    #[must_use]
    pub fn for_content(mime_type: &str, filename: &str, force_download: bool) -> Self {
        let t = base_mime_type(mime_type);
        let (content_type, kind, csp) = if force_download {
            (OCTET_STREAM.to_owned(), Disposition::Attachment, Some(SANDBOX))
        } else if t == "application/pdf" {
            /* Chrome's PDF viewer does not render under a CSP sandbox. */
            (t, Disposition::Inline, None)
        } else if INLINE_IMAGE_TYPES.contains(&t.as_str())
            || t.starts_with("video/")
            || t.starts_with("audio/")
        {
            (t, Disposition::Inline, Some(SANDBOX))
        } else if t == "image/svg+xml" {
            (t, Disposition::Attachment, Some(SVG_CSP))
        } else if is_text_like(&t) {
            (
                "text/plain; charset=utf-8".to_owned(),
                Disposition::Inline,
                Some(SANDBOX),
            )
        } else {
            (OCTET_STREAM.to_owned(), Disposition::Attachment, Some(SANDBOX))
        };
        Self {
            content_type,
            content_disposition: content_disposition(kind, filename),
            content_security_policy: csp,
        }
    }

    /// Every header as `(name, value)`, in the TS insertion order.
    #[must_use]
    pub fn pairs(&self) -> Vec<(&'static str, &str)> {
        let mut out = vec![
            ("X-Content-Type-Options", Self::X_CONTENT_TYPE_OPTIONS),
            ("Content-Type", self.content_type.as_str()),
            ("Content-Disposition", self.content_disposition.as_str()),
        ];
        if let Some(csp) = self.content_security_policy {
            out.push(("Content-Security-Policy", csp));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(mime: &str, name: &str) -> Vec<(String, String)> {
        let h = ContentHeaders::for_content(mime, name, false);
        h.pairs()
            .into_iter()
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect()
    }

    fn expected(content_type: &str, disposition: &str, csp: Option<&str>) -> Vec<(String, String)> {
        let mut out = vec![
            ("X-Content-Type-Options".to_owned(), "nosniff".to_owned()),
            ("Content-Type".to_owned(), content_type.to_owned()),
            ("Content-Disposition".to_owned(), disposition.to_owned()),
        ];
        if let Some(csp) = csp {
            out.push(("Content-Security-Policy".to_owned(), csp.to_owned()));
        }
        out
    }

    #[test]
    fn text_like_types() {
        for (mime, text) in [
            ("text/plain", true),
            ("text/html", true),
            ("TEXT/CSV; charset=utf-8", true),
            ("application/json", true),
            ("application/xml", true),
            ("application/javascript", true),
            ("application/x-sh", true),
            ("application/x-yaml", true),
            ("application/yaml", true),
            ("application/toml", true),
            ("application/sql", true),
            (" Application/JSON ", true),
            ("application/pdf", false),
            ("image/svg+xml", false),
            ("application/octet-stream", false),
            ("application/jsonx", false),
            ("", false),
        ] {
            assert_eq!(is_text_like(mime), text, "{mime:?}");
        }
    }

    #[test]
    fn media_renders_inline_sandboxed() {
        for mime in [
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
            "image/avif",
            "image/bmp",
            "image/x-icon",
            "video/mp4",
            "video/webm",
            "audio/mpeg",
            "audio/wav",
        ] {
            assert_eq!(
                headers(mime, "f.bin"),
                expected(
                    mime,
                    "inline; filename=\"f.bin\"; filename*=UTF-8''f.bin",
                    Some(SANDBOX)
                ),
                "{mime}"
            );
        }
        assert_eq!(
            ContentHeaders::for_content("IMAGE/PNG; foo=bar", "a.png", false).content_type,
            "image/png"
        );
    }

    #[test]
    fn pdf_inline_without_csp() {
        assert_eq!(
            headers("application/pdf", "doc.pdf"),
            expected(
                "application/pdf",
                "inline; filename=\"doc.pdf\"; filename*=UTF-8''doc.pdf",
                None
            )
        );
    }

    #[test]
    fn svg_always_downloads() {
        assert_eq!(
            headers("image/svg+xml", "logo.svg"),
            expected(
                "image/svg+xml",
                "attachment; filename=\"logo.svg\"; filename*=UTF-8''logo.svg",
                Some(SVG_CSP)
            )
        );
    }

    #[test]
    fn text_like_is_plain_text() {
        for mime in [
            "text/html",
            "text/plain",
            "application/javascript",
            "application/json",
            "text/xml; charset=latin1",
        ] {
            let h = ContentHeaders::for_content(mime, "x.txt", false);
            assert_eq!(h.content_type, "text/plain; charset=utf-8");
            assert!(h.content_disposition.starts_with("inline;"));
            assert_eq!(h.content_security_policy, Some(SANDBOX));
        }
    }

    #[test]
    fn unknown_types_download() {
        for mime in [
            "application/octet-stream",
            "application/zip",
            "application/x-msdownload",
            "image/tiff",
            "",
            "garbage",
        ] {
            assert_eq!(
                headers(mime, "a.bin"),
                expected(
                    OCTET_STREAM,
                    "attachment; filename=\"a.bin\"; filename*=UTF-8''a.bin",
                    Some(SANDBOX)
                ),
                "{mime:?}"
            );
        }
    }

    #[test]
    fn force_download_overrides_everything() {
        for mime in ["image/png", "application/pdf", "text/html", "image/svg+xml"] {
            let h = ContentHeaders::for_content(mime, "f", true);
            let pairs: Vec<(String, String)> = h
                .pairs()
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v.to_owned()))
                .collect();
            assert_eq!(
                pairs,
                expected(
                    OCTET_STREAM,
                    "attachment; filename=\"f\"; filename*=UTF-8''f",
                    Some(SANDBOX)
                )
            );
        }
    }

    #[test]
    fn filename_encoding() {
        for (name, tail) in [
            ("plain.txt", "filename=\"plain.txt\"; filename*=UTF-8''plain.txt"),
            (
                "with space.txt",
                "filename=\"with space.txt\"; filename*=UTF-8''with%20space.txt",
            ),
            (
                "quo\"te.txt",
                "filename=\"quo_te.txt\"; filename*=UTF-8''quo%22te.txt",
            ),
            (
                "back\\slash.txt",
                "filename=\"back_slash.txt\"; filename*=UTF-8''back%5Cslash.txt",
            ),
            (
                "résumé.pdf",
                "filename=\"r_sum_.pdf\"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf",
            ),
            (
                "日本.txt",
                "filename=\"__.txt\"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.txt",
            ),
            (
                "line\r\nbreak.txt",
                "filename=\"line__break.txt\"; filename*=UTF-8''line%0D%0Abreak.txt",
            ),
            (
                "semi;colon.txt",
                "filename=\"semi;colon.txt\"; filename*=UTF-8''semi%3Bcolon.txt",
            ),
            (
                "📁(1)*!~'.txt",
                "filename=\"__(1)*!~'.txt\"; filename*=UTF-8''%F0%9F%93%81(1)*!~'.txt",
            ),
            ("", "filename=\"\"; filename*=UTF-8''"),
        ] {
            assert_eq!(
                ContentHeaders::for_content("application/zip", name, false).content_disposition,
                format!("attachment; {tail}"),
                "{name:?}"
            );
        }
        let value =
            ContentHeaders::for_content("text/plain", "evil\"\r\nSet-Cookie: a=b", false).content_disposition;
        assert!(!value.contains(['\r', '\n']));
        assert_eq!(value.split('"').count(), 3);
    }
}
