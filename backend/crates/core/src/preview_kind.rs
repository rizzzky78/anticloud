//! Preview and render kind classification (W1-D; port of `lib/preview-kind.ts` and the
//! pure parts of `lib/thumbnail-renderers.ts` / `lib/thumbnails.ts`).
//!
//! Two questions live here. [`preview_kind_for`] picks the in-app viewer: media and PDF
//! need a matching stored MIME type (the browser renders them straight from the
//! response), while text and office formats are parsed in the page, so their extension is
//! enough. [`render_kind_for`] picks the worker renderer that draws a thumbnail. The
//! renderers themselves (process calls, Gotenberg, image encoding) belong to the worker.

use crate::paths::{base_mime_type, is_js_space, js_trim, utf16_len};

const MB: u64 = 1024 * 1024;

/// Which in-app viewer renders a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FilePreviewKind {
    /// `<img>`.
    Image,
    /// `<video>`.
    Video,
    /// `<audio>`.
    Audio,
    /// The browser's PDF viewer.
    Pdf,
    /// Plain text / source.
    Text,
    /// Rendered Markdown.
    Markdown,
    /// Word documents.
    Docx,
    /// Spreadsheets and CSV/TSV.
    Sheet,
    /// Presentations.
    Slides,
}

impl FilePreviewKind {
    /// Largest file the viewer loads in the browser; `None` = streamed, no cap
    /// (`PREVIEW_MAX_BYTES`).
    #[must_use]
    pub const fn max_bytes(self) -> Option<u64> {
        match self {
            Self::Image | Self::Video | Self::Audio | Self::Pdf => None,
            Self::Text | Self::Markdown => Some(5 * MB),
            Self::Docx => Some(30 * MB),
            Self::Sheet => Some(20 * MB),
            Self::Slides => Some(50 * MB),
        }
    }
}

const TEXT_EXTENSIONS: &[&str] = &[
    "txt",
    "rst",
    "log",
    "json",
    "jsonc",
    "json5",
    "xml",
    "yml",
    "yaml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "env",
    "properties",
    "sh",
    "bash",
    "zsh",
    "fish",
    "ps1",
    "bat",
    "cmd",
    "sql",
    "js",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "jsx",
    "css",
    "scss",
    "sass",
    "less",
    "html",
    "htm",
    "vue",
    "svelte",
    "astro",
    "py",
    "rb",
    "go",
    "rs",
    "java",
    "kt",
    "kts",
    "scala",
    "c",
    "h",
    "cpp",
    "cc",
    "hpp",
    "cs",
    "php",
    "swift",
    "dart",
    "lua",
    "r",
    "pl",
    "gradle",
    "dockerfile",
    "makefile",
    "gitignore",
    "editorconfig",
    "tex",
    "srt",
    "vtt",
    "graphql",
    "gql",
    "proto",
    "prisma",
    "tf",
    "hcl",
    "diff",
    "patch",
    "lock",
];
const MARKDOWN_EXTENSIONS: &[&str] = &["md", "markdown", "mdx", "mkd"];
const MARKDOWN_TYPES: &[&str] = &["text/markdown", "text/x-markdown"];
const DOCX_EXTENSIONS: &[&str] = &["docx", "docm", "dotx", "dotm"];
const SHEET_EXTENSIONS: &[&str] = &["xlsx", "xlsm", "xlsb", "xls", "ods", "csv", "tsv"];
const SLIDES_EXTENSIONS: &[&str] = &["pptx", "ppsx", "pptm"];
const DOCX_TYPES: &[&str] = &[
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-word.document.macroenabled.12",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
];
const SHEET_TYPES: &[&str] = &[
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-excel",
    "application/vnd.ms-excel.sheet.macroenabled.12",
    "application/vnd.ms-excel.sheet.binary.macroenabled.12",
    "application/vnd.oasis.opendocument.spreadsheet",
    "text/csv",
    "text/tab-separated-values",
];
const SLIDES_TYPES: &[&str] = &[
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
    "application/vnd.ms-powerpoint.presentation.macroenabled.12",
];
const TEXT_TYPES: &[&str] = &[
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-sh",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/sql",
];
/// Raster images the browser decodes; SVG renders safely through `<img>`.
const IMAGE_TYPES: &[&str] = &[
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/bmp",
    "image/x-icon",
    "image/vnd.microsoft.icon",
    "image/svg+xml",
];

/// Lowercased extension of the last path segment; extension-less names (`Dockerfile`)
/// and dotfiles (`.gitignore`) return the whole lowercased name.
#[must_use]
pub fn file_extension(name: &str) -> String {
    let lower = name.to_lowercase();
    let base = lower.rsplit(['\\', '/']).next().unwrap_or_default();
    match base.rfind('.') {
        Some(dot) if dot > 0 => base[dot + 1..].to_owned(),
        _ => base.to_owned(),
    }
}

/// The viewer for a stored file, or `None` when nothing in the app can render it.
#[must_use]
pub fn preview_kind_for(mime_type: &str, name: &str) -> Option<FilePreviewKind> {
    let t = base_mime_type(mime_type);
    let t = t.as_str();
    let ext = file_extension(name);
    let ext = ext.as_str();

    /* Parsed formats first: browsers label `.ts` as video/mp2t and CSV as text. */
    if DOCX_TYPES.contains(&t) || DOCX_EXTENSIONS.contains(&ext) {
        return Some(FilePreviewKind::Docx);
    }
    if SHEET_TYPES.contains(&t) || SHEET_EXTENSIONS.contains(&ext) {
        return Some(FilePreviewKind::Sheet);
    }
    if SLIDES_TYPES.contains(&t) || SLIDES_EXTENSIONS.contains(&ext) {
        return Some(FilePreviewKind::Slides);
    }
    if MARKDOWN_TYPES.contains(&t) || MARKDOWN_EXTENSIONS.contains(&ext) {
        return Some(FilePreviewKind::Markdown);
    }
    if TEXT_EXTENSIONS.contains(&ext) {
        return Some(FilePreviewKind::Text);
    }

    if IMAGE_TYPES.contains(&t) {
        Some(FilePreviewKind::Image)
    } else if t.starts_with("video/") {
        Some(FilePreviewKind::Video)
    } else if t.starts_with("audio/") {
        Some(FilePreviewKind::Audio)
    } else if t == "application/pdf" {
        Some(FilePreviewKind::Pdf)
    } else if t.starts_with("text/") || TEXT_TYPES.contains(&t) {
        Some(FilePreviewKind::Text)
    } else {
        None
    }
}

/// Edge of the square box thumbnails are resized into (`THUMB_SIZE`).
pub const THUMB_SIZE: u32 = 320;
/// Bytes of a text file read for its preview page.
pub const TEXT_PREFIX_BYTES: u64 = 64 * 1024;
/// Text page size: lines.
const TEXT_LINES: usize = 40;
/// Text page size: columns (code points).
const TEXT_COLUMNS: usize = 80;

/// Arguments every ffmpeg call starts with; only network protocols for the presigned URL.
pub const FFMPEG_BASE: &[&str] = &[
    "-hide_banner",
    "-loglevel",
    "error",
    "-protocol_whitelist",
    "http,https,tcp,tls",
];
/// Demuxers allowed for video input (`-format_whitelist`).
pub const VIDEO_FORMATS: &str = "mov,mp4,m4a,3gp,matroska,webm,avi,mpegts,flv,ogg,asf";
/// Demuxers allowed for audio input: the video list plus pure audio demuxers. Playlist and
/// concat demuxers stay excluded.
pub const AUDIO_FORMATS: &str =
    "mov,mp4,m4a,3gp,matroska,webm,avi,mpegts,flv,ogg,asf,mp3,wav,flac,aac,aiff,caf,wv,ape";

/// Which worker renderer pictures a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RenderKind {
    /// Raster image, resized as is.
    Image,
    /// Self-contained SVG, rasterised.
    Svg,
    /// Page 1 of a PDF.
    Pdf,
    /// Office document through Gotenberg, then page 1.
    Office,
    /// A frame near 1 s.
    Video,
    /// Cover art, else a waveform.
    Audio,
    /// The first lines as a page.
    Text,
}

impl RenderKind {
    /// Largest source the renderer accepts; `None` for range or prefix reads
    /// (`RENDER_MAX_BYTES`).
    #[must_use]
    pub const fn max_bytes(self) -> Option<u64> {
        match self {
            Self::Image => Some(80 * MB),
            Self::Svg => Some(5 * MB),
            Self::Pdf => Some(200 * MB),
            Self::Office => Some(100 * MB),
            Self::Video | Self::Audio | Self::Text => None,
        }
    }
}

/// Raster formats the image pipeline decodes.
const RASTER_TYPES: &[&str] = &[
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
    "image/tiff",
    "image/bmp",
    "image/heic",
    "image/heif",
];

/// Extensions `LibreOffice` converts. They name the temp file, so only a member of this set
/// ever reaches Gotenberg.
const OFFICE_EXTENSIONS: &[&str] = &[
    "docx", "docm", "dotx", "dotm", "xlsx", "xlsm", "xlsb", "pptx", "ppsx", "pptm", "doc", "dot", "odt",
    "ott", "rtf", "wpd", "ppt", "pps", "odp", "xls", "ods", "csv", "tsv",
];

/// Extension for office content whose name carries none, by MIME type.
const OFFICE_EXTENSION_BY_TYPE: &[(&str, &str)] = &[
    (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "docx",
    ),
    ("application/vnd.ms-word.document.macroenabled.12", "docm"),
    (
        "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
        "dotx",
    ),
    (
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "xlsx",
    ),
    ("application/vnd.ms-excel.sheet.macroenabled.12", "xlsm"),
    ("application/vnd.ms-excel.sheet.binary.macroenabled.12", "xlsb"),
    (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "pptx",
    ),
    (
        "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
        "ppsx",
    ),
    (
        "application/vnd.ms-powerpoint.presentation.macroenabled.12",
        "pptm",
    ),
    ("application/msword", "doc"),
    ("application/rtf", "rtf"),
    ("text/rtf", "rtf"),
    ("application/vnd.ms-excel", "xls"),
    ("application/vnd.ms-powerpoint", "ppt"),
    ("application/vnd.oasis.opendocument.text", "odt"),
    ("application/vnd.oasis.opendocument.spreadsheet", "ods"),
    ("application/vnd.oasis.opendocument.presentation", "odp"),
    ("text/csv", "csv"),
    ("text/tab-separated-values", "tsv"),
];

/// The validated extension for office content, or `None` when it is not office.
#[must_use]
pub fn office_extension(mime_type: &str, display_name: &str) -> Option<&'static str> {
    let ext = file_extension(display_name);
    if let Some(known) = OFFICE_EXTENSIONS.iter().find(|e| **e == ext) {
        return Some(known);
    }
    let t = base_mime_type(mime_type);
    OFFICE_EXTENSION_BY_TYPE
        .iter()
        .find(|(mime, _)| *mime == t)
        .map(|(_, ext)| *ext)
}

/// Which renderer pictures this content, or `None` to keep the type icon.
#[must_use]
pub fn render_kind_for(mime_type: &str, display_name: &str) -> Option<RenderKind> {
    let t = base_mime_type(mime_type);
    /* Sniffed raster types win over the name: their bytes are known images. */
    if RASTER_TYPES.contains(&t.as_str()) {
        return Some(RenderKind::Image);
    }
    if t == "image/svg+xml" {
        return Some(RenderKind::Svg);
    }
    if office_extension(&t, display_name).is_some() {
        return Some(RenderKind::Office);
    }
    match preview_kind_for(&t, display_name)? {
        FilePreviewKind::Docx | FilePreviewKind::Sheet | FilePreviewKind::Slides => Some(RenderKind::Office),
        FilePreviewKind::Text | FilePreviewKind::Markdown => Some(RenderKind::Text),
        FilePreviewKind::Pdf => Some(RenderKind::Pdf),
        FilePreviewKind::Video => Some(RenderKind::Video),
        FilePreviewKind::Audio => Some(RenderKind::Audio),
        FilePreviewKind::Image => None,
    }
}

/// Whether a thumbnail is made for this content (`supportsThumbnail`): a renderer exists,
/// the size is within its cap, and office kinds need Gotenberg configured.
#[must_use]
pub fn supports_thumbnail(
    mime_type: &str,
    size: u64,
    display_name: &str,
    office_previews_enabled: bool,
) -> bool {
    match render_kind_for(mime_type, display_name) {
        None => false,
        Some(RenderKind::Office) if !office_previews_enabled => false,
        Some(kind) => kind.max_bytes().is_none_or(|max| size <= max),
    }
}

/// `s` with leading JavaScript whitespace skipped.
fn skip_space(s: &str) -> &str {
    s.trim_start_matches(is_js_space)
}

/// A reference that stays inside the document: a fragment or a `data:` URI.
fn is_local_ref(value: &str) -> bool {
    let v = js_trim(value).to_lowercase();
    v.starts_with('#') || v.starts_with("data:")
}

/// ASCII case-insensitive substring test (the `/i` regexes of the TS checks).
fn contains_ignore_case(haystack: &str, needle: &str) -> bool {
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

/// `/\bhref\s*=\s*(["'])([\s\S]*?)\1/i` anchored at `rest`: the value and the text after
/// the match.
fn match_href(rest: &str) -> Option<(&str, &str)> {
    let after = skip_space(rest.get(4..)?).strip_prefix('=')?;
    let after = skip_space(after);
    let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''))?;
    let body = &after[1..];
    let end = body.find(quote)?;
    Some((&body[..end], &body[end + 1..]))
}

/// `/url\(\s*(["']?)([^"')]*)\1\s*\)/i` anchored at `rest`: the value and the text after
/// the match. Backtracking cannot change the outcome of this pattern, so one forward pass
/// decides it.
fn match_url(rest: &str) -> Option<(&str, &str)> {
    let after = skip_space(rest.get(4..)?);
    let (quote, body) = match after.chars().next() {
        Some(q @ ('"' | '\'')) => (Some(q), &after[1..]),
        _ => (None, after),
    };
    let end = body.find(['"', '\'', ')']).unwrap_or(body.len());
    let (value, tail) = body.split_at(end);
    let tail = match quote {
        Some(q) => skip_space(tail.strip_prefix(q)?),
        None => tail,
    };
    Some((value, tail.strip_prefix(')')?))
}

/// Every value a pattern captures in `svg`, scanning left to right like `matchAll`.
/// `at` decides whether the pattern may start at a byte offset.
fn all_refs_local(
    svg: &str,
    at: impl Fn(&[u8], usize) -> bool,
    matcher: impl Fn(&str) -> Option<(&str, &str)>,
) -> bool {
    let bytes = svg.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if at(bytes, i)
            && let Some((value, tail)) = matcher(&svg[i..])
        {
            if !is_local_ref(value) {
                return false;
            }
            i = svg.len() - tail.len();
            continue;
        }
        i += 1;
    }
    true
}

/// True when an SVG loads nothing from outside itself: every `href` / `xlink:href` and
/// CSS `url()` is a fragment or a `data:` URI, and there are no entity declarations or
/// `@import`s. Only such SVGs are rasterised for thumbnails.
///
/// TS quirk kept: an empty `url()` counts as external, so it rejects the SVG.
#[must_use]
pub fn svg_is_self_contained(svg: &str) -> bool {
    if contains_ignore_case(svg, "<!ENTITY") || contains_ignore_case(svg, "@import") {
        return false;
    }
    let is_word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let href_at = |b: &[u8], i: usize| {
        b.get(i..i + 4).is_some_and(|w| w.eq_ignore_ascii_case(b"href")) && (i == 0 || !is_word(b[i - 1]))
    };
    let url_at = |b: &[u8], i: usize| b.get(i..i + 4).is_some_and(|w| w.eq_ignore_ascii_case(b"url("));
    all_refs_local(svg, href_at, match_href) && all_refs_local(svg, url_at, match_url)
}

/// More than 2 % NUL or U+FFFD characters (of the UTF-16 length, as in TS): binary.
#[must_use]
pub fn is_binary_text(text: &str) -> bool {
    let len = utf16_len(text);
    if len == 0 {
        return false;
    }
    let bad = text
        .chars()
        .filter(|c| matches!(c, '\u{0000}' | '\u{FFFD}'))
        .count();
    /* bad / len > 0.02, without a float cast. */
    bad * 50 > len
}

/// XML-escape `s` for SVG text content.
fn escape_xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

/// Characters XML 1.0 cannot carry, dropped from text pages.
const fn is_xml_forbidden(c: char) -> bool {
    matches!(c, '\u{0000}'..='\u{0008}' | '\u{000B}' | '\u{000C}' | '\u{000E}'..='\u{001F}' | '\u{FFFE}' | '\u{FFFF}')
}

/// The first 40 lines × 80 columns of `text` as a 640×800 "page" SVG. HTML and Markdown
/// appear as source: every line is XML-escaped, never interpreted.
#[must_use]
pub fn text_page_svg(text: &str) -> String {
    let unified = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut tspans = String::new();
    for (i, line) in unified.split('\n').take(TEXT_LINES).enumerate() {
        let cleaned: String = line
            .replace('\t', "  ")
            .chars()
            .filter(|c| !is_xml_forbidden(*c))
            .take(TEXT_COLUMNS)
            .collect();
        /* y = 36 + i * 18.5, printed like a JavaScript number. */
        let twice = 72 + 37 * i;
        let y = if twice % 2 == 0 {
            format!("{}", twice / 2)
        } else {
            format!("{}.5", twice / 2)
        };
        tspans.push_str("<tspan x=\"24\" y=\"");
        tspans.push_str(&y);
        tspans.push_str("\">");
        tspans.push_str(&escape_xml(&cleaned));
        tspans.push_str("</tspan>");
    }
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"640\" height=\"800\" viewBox=\"0 0 640 800\">\
         <rect width=\"640\" height=\"800\" fill=\"#f7f7f5\"/>\
         <text font-family=\"DejaVu Sans Mono, monospace\" font-size=\"14\" fill=\"#3b3f45\" \
         xml:space=\"preserve\">{tspans}</text></svg>"
    )
}

/// The page SVG for a text file's leading bytes, or `None` when there is nothing to
/// picture (binary or blank). Decodes like `new TextDecoder("utf-8")`: a leading BOM is
/// dropped and invalid sequences become U+FFFD.
#[must_use]
pub fn text_page_for(prefix: &[u8]) -> Option<String> {
    let bytes = prefix.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(prefix);
    let text = String::from_utf8_lossy(bytes);
    if is_binary_text(&text) || js_trim(&text).is_empty() {
        return None;
    }
    Some(text_page_svg(&text))
}

#[cfg(test)]
mod tests {
    use super::FilePreviewKind as P;
    use super::RenderKind as R;
    use super::*;

    #[test]
    fn file_extensions() {
        for (name, expected) in [
            ("report.PDF", "pdf"),
            ("archive.tar.gz", "gz"),
            ("folder/sub/notes.md", "md"),
            ("C:\\Users\\me\\data.CSV", "csv"),
            ("Dockerfile", "dockerfile"),
            ("Makefile", "makefile"),
            (".gitignore", ".gitignore"),
            ("", ""),
        ] {
            assert_eq!(file_extension(name), expected, "{name:?}");
        }
    }

    #[test]
    fn preview_kinds() {
        let cases: &[(&str, &str, Option<FilePreviewKind>)] = &[
            ("image/png", "a.png", Some(P::Image)),
            ("image/jpeg", "a.jpg", Some(P::Image)),
            ("image/avif", "a.avif", Some(P::Image)),
            ("image/svg+xml", "logo.svg", Some(P::Image)),
            ("image/x-icon", "favicon.ico", Some(P::Image)),
            ("image/tiff", "scan.tiff", None),
            ("image/heic", "photo.heic", None),
            ("video/mp4", "clip.mp4", Some(P::Video)),
            ("audio/mpeg", "song.mp3", Some(P::Audio)),
            ("application/pdf", "doc.pdf", Some(P::Pdf)),
            ("application/octet-stream", "doc.pdf", None),
            ("application/octet-stream", "clip.mp4", None),
            ("application/octet-stream", "letter.docx", Some(P::Docx)),
            (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "noext",
                Some(P::Docx),
            ),
            ("application/octet-stream", "budget.xlsx", Some(P::Sheet)),
            (
                "application/vnd.oasis.opendocument.spreadsheet",
                "sheet",
                Some(P::Sheet),
            ),
            ("application/octet-stream", "deck.pptx", Some(P::Slides)),
            ("application/octet-stream", "README.md", Some(P::Markdown)),
            ("text/x-markdown", "notes", Some(P::Markdown)),
            ("application/octet-stream", "main.go", Some(P::Text)),
            ("application/octet-stream", "Dockerfile", Some(P::Text)),
            ("application/json", "data", Some(P::Text)),
            ("text/plain", "notes", Some(P::Text)),
            ("text/html", "page.html", Some(P::Text)),
            ("video/mp2t", "index.ts", Some(P::Text)),
            ("text/csv", "rows.csv", Some(P::Sheet)),
            ("text/plain", "rows.tsv", Some(P::Sheet)),
            ("Text/Plain; charset=utf-8", "notes", Some(P::Text)),
            ("IMAGE/PNG", "A.PNG", Some(P::Image)),
            ("application/zip", "bundle.zip", None),
            ("application/x-msdownload", "setup.exe", None),
            ("application/octet-stream", "blob", None),
        ];
        for (mime, name, expected) in cases {
            assert_eq!(preview_kind_for(mime, name), *expected, "{mime:?} {name:?}");
        }
    }

    #[test]
    fn preview_caps() {
        for kind in [P::Image, P::Video, P::Audio, P::Pdf] {
            assert_eq!(kind.max_bytes(), None);
        }
        assert_eq!(P::Text.max_bytes(), Some(5 * MB));
        assert_eq!(P::Markdown.max_bytes(), Some(5 * MB));
        assert_eq!(P::Docx.max_bytes(), Some(30 * MB));
        assert_eq!(P::Sheet.max_bytes(), Some(20 * MB));
        assert_eq!(P::Slides.max_bytes(), Some(50 * MB));
    }

    #[test]
    fn render_kinds() {
        let cases: &[(&str, &str, Option<RenderKind>)] = &[
            ("image/png", "photo.png", Some(R::Image)),
            ("image/heic", "photo.heic", Some(R::Image)),
            ("image/jpeg", "notes.txt", Some(R::Image)),
            ("image/svg+xml", "logo.svg", Some(R::Svg)),
            ("application/pdf", "report.pdf", Some(R::Pdf)),
            (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "a.docx",
                Some(R::Office),
            ),
            ("application/octet-stream", "legacy.doc", Some(R::Office)),
            ("application/msword", "no-extension", Some(R::Office)),
            ("application/octet-stream", "budget.xls", Some(R::Office)),
            ("application/octet-stream", "deck.ppt", Some(R::Office)),
            ("application/octet-stream", "letter.odt", Some(R::Office)),
            ("text/rtf", "memo.rtf", Some(R::Office)),
            ("text/csv", "data.csv", Some(R::Office)),
            ("text/plain", "data.tsv", Some(R::Office)),
            ("video/mp4", "clip.mp4", Some(R::Video)),
            ("audio/mpeg", "song.mp3", Some(R::Audio)),
            ("video/mp2t", "index.ts", Some(R::Text)),
            ("text/plain", "notes.txt", Some(R::Text)),
            ("text/markdown", "README.md", Some(R::Text)),
            ("text/html", "page.html", Some(R::Text)),
            ("application/json", "data", Some(R::Text)),
            ("application/octet-stream", "Dockerfile", Some(R::Text)),
            ("application/zip", "bundle.zip", None),
            ("application/octet-stream", "setup.exe", None),
            ("font/woff2", "font.woff2", None),
            ("image/x-icon", "favicon.ico", None),
            ("", "", None),
        ];
        for (mime, name, expected) in cases {
            assert_eq!(render_kind_for(mime, name), *expected, "{mime:?} {name:?}");
        }
        assert_eq!(R::Image.max_bytes(), Some(80 * MB));
        assert_eq!(R::Svg.max_bytes(), Some(5 * MB));
        assert_eq!(R::Pdf.max_bytes(), Some(200 * MB));
        assert_eq!(R::Office.max_bytes(), Some(100 * MB));
        assert_eq!(R::Video.max_bytes(), None);
        assert_eq!(R::Text.max_bytes(), None);
        assert_eq!(office_extension("application/msword", "a"), Some("doc"));
        assert_eq!(office_extension("text/plain", "A.DOCX"), Some("docx"));
        assert_eq!(office_extension("text/plain", "a.txt"), None);
        assert_eq!(
            AUDIO_FORMATS,
            format!("{VIDEO_FORMATS},mp3,wav,flac,aac,aiff,caf,wv,ape")
        );
    }

    #[test]
    fn thumbnail_support() {
        for mime in [
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/gif",
            "image/avif",
            "image/tiff",
            "image/bmp",
            "image/heic",
            "image/heif",
            "IMAGE/PNG; x=y",
            "image/svg+xml",
            "video/mp4",
            "audio/mpeg",
            "application/pdf",
            "text/plain",
        ] {
            assert!(supports_thumbnail(mime, 1024, "", true), "{mime}");
        }
        for mime in ["image/x-icon", "application/zip", "application/octet-stream", ""] {
            assert!(!supports_thumbnail(mime, 1024, "", true), "{mime:?}");
        }
        assert!(!supports_thumbnail("image/svg+xml", 5 * MB + 1, "", true));
        assert!(supports_thumbnail("application/pdf", 200 * MB, "", true));
        assert!(!supports_thumbnail("application/pdf", 200 * MB + 1, "", true));
        assert!(supports_thumbnail("video/mp4", 10u64.pow(12), "", true));
        for (size, expected) in [
            (0, true),
            (80 * MB, true),
            (80 * MB + 1, false),
            (10u64.pow(15), false),
        ] {
            assert_eq!(
                supports_thumbnail("image/png", size, "", true),
                expected,
                "{size}"
            );
        }
        assert!(supports_thumbnail("application/msword", 1024, "a.doc", true));
        assert!(!supports_thumbnail("application/msword", 1024, "a.doc", false));
    }

    #[test]
    fn text_pages() {
        let svg = text_page_svg("<script>alert(\"x\")</script> & 'y'");
        assert!(svg.contains("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &apos;y&apos;"));
        assert!(!svg.contains("<script>"));
        assert_eq!(svg.matches("<tspan").count(), 1);

        let text = (0..60)
            .map(|i| format!("{i}\t{}", "x".repeat(200)))
            .collect::<Vec<_>>()
            .join("\r\n");
        let svg = text_page_svg(&text);
        let lines: Vec<&str> = svg
            .split("<tspan")
            .skip(1)
            .map(|t| &t[t.find('>').unwrap() + 1..t.find("</tspan>").unwrap()])
            .collect();
        assert_eq!(lines.len(), 40);
        assert!(lines[0].starts_with("0  x"));
        assert!(lines.iter().all(|l| l.chars().count() <= 80));
        assert!(!svg.contains('\t'));
        assert!(
            svg.contains("<tspan x=\"24\" y=\"36\">")
                && svg.contains("y=\"54.5\"")
                && svg.contains("y=\"757.5\"")
        );

        assert!(text_page_svg("a\u{0001}b\u{001F}c").contains(">abc<"));
        assert!(text_page_svg("a\rb").contains("y=\"54.5\">b<"));
        assert_eq!(
            text_page_svg("hi"),
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"640\" height=\"800\" viewBox=\"0 0 640 800\">\
             <rect width=\"640\" height=\"800\" fill=\"#f7f7f5\"/><text font-family=\"DejaVu Sans Mono, monospace\" \
             font-size=\"14\" fill=\"#3b3f45\" xml:space=\"preserve\"><tspan x=\"24\" y=\"36\">hi</tspan></text></svg>"
        );
    }

    #[test]
    fn binary_text() {
        assert!(!is_binary_text("const x = 1;\nconsole.log(x);\n"));
        assert!(!is_binary_text(""));
        assert!(!is_binary_text(&format!("{}\u{FFFD}", "a".repeat(99))));
        assert!(is_binary_text(&format!(
            "{}{}",
            "a".repeat(90),
            "\u{0000}".repeat(10)
        )));
        let decoded = String::from_utf8_lossy(&[0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x00]);
        assert!(is_binary_text(&decoded));
        assert!(!is_binary_text(&format!("{}\u{0000}", "a".repeat(49))));
        assert!(is_binary_text(&format!("{}\u{0000}", "a".repeat(48))));
    }

    #[test]
    fn text_page_from_bytes() {
        assert_eq!(text_page_for(b""), None);
        assert_eq!(text_page_for(b" \n\t"), None);
        assert_eq!(
            text_page_for(&[0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x00]),
            None
        );
        let page = text_page_for(b"\xEF\xBB\xBFhello").unwrap();
        assert!(page.contains(">hello</tspan>"));
    }

    #[test]
    fn self_contained_svgs() {
        let ok = "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\">\
                  <defs><linearGradient id=\"g\"/></defs><rect fill=\"url(#g)\"/>\
                  <use href=\"#g\"/><use xlink:href='#g'/><image href=\"data:image/png;base64,AAAA\"/></svg>";
        assert!(svg_is_self_contained(ok));
        assert!(svg_is_self_contained(
            "<svg><rect style=\"fill:url( '#a' )\"/><a href = \" #x\"/></svg>"
        ));
        assert!(svg_is_self_contained("<svg><use ahref=\"http://x\"/></svg>"));
        for svg in [
            "<svg><image href=\"https://evil.example/x.png\"/></svg>",
            "<svg><image xlink:href=\"file:///etc/passwd\"/></svg>",
            "<svg><use HREF = 'other.svg#a'/></svg>",
            "<svg><image href=\"&#x68;ttp://evil.example/\"/></svg>",
            "<svg><rect style=\"fill:url(http://evil.example/p.svg#x)\"/></svg>",
            "<svg><style>@import \"https://evil.example/a.css\";</style></svg>",
            "<!DOCTYPE svg [<!ENTITY x SYSTEM \"file:///etc/passwd\">]><svg>&x;</svg>",
            "<svg><rect style=\"fill:URL(\t'//evil.example/a' )\"/></svg>",
            "<svg><rect style=\"fill:url()\"/></svg>",
            "<svg><a data-href='#ok' href='https://x'/></svg>",
        ] {
            assert!(!svg_is_self_contained(svg), "{svg}");
        }
        /* An unterminated attribute value is no match at all, as in the regex. */
        assert!(svg_is_self_contained("<svg><use href=\"https://x/></svg>"));
        assert!(svg_is_self_contained(
            "<svg><rect fill=\"url('https://x)\"/></svg>"
        ));
    }
}
