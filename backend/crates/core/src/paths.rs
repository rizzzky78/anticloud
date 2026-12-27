//! Folder path, display-name and MIME-type rules (R3/W1-D; port of `lib/paths.ts`).
//!
//! Every user-supplied path, name and MIME type is normalised here before it reaches a
//! service, so the stored values stay byte-identical to what the TypeScript code wrote.
//! JavaScript measures and slices strings in UTF-16 code units and trims a slightly
//! different whitespace set than Rust, so the helpers below reproduce those rules instead
//! of using `str::len` / `str::trim`.

use std::collections::HashSet;
use std::hash::BuildHasher;

use crate::error::AppError;

/// Longest folder path segment, in UTF-16 code units.
const MAX_SEGMENT: usize = 128;
/// Deepest folder path, in segments.
pub(crate) const MAX_DEPTH: usize = 32;

/// Entries per upload name-conflict check; the dialog sends larger batches in chunks.
pub const UPLOAD_CONFLICT_BATCH: usize = 500;

/// Whether `c` is whitespace for JavaScript's `String.prototype.trim` and regex `\s`
/// (`WhiteSpace` and `LineTerminator`). Unlike Rust's `char::is_whitespace` it includes U+FEFF and excludes
/// U+0085.
pub(crate) const fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'..='\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200A}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    )
}

/// `s.trim()` with JavaScript's whitespace set.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// JavaScript `s.length`: UTF-16 code units.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// JavaScript `s.slice(0, max)` in UTF-16 code units.
///
/// TS quirk: JavaScript can cut a surrogate pair and keep a lone high surrogate, which a
/// Rust `str` cannot hold, so a character that would be cut is dropped whole.
pub(crate) fn truncate_utf16(s: &str, max: usize) -> &str {
    let mut units = 0;
    for (index, c) in s.char_indices() {
        units += c.len_utf16();
        if units > max {
            return &s[..index];
        }
    }
    s
}

/// Whether `c` is in the `[\u0000-\u001f\u007f]` class every name rule strips.
const fn is_control(c: char) -> bool {
    matches!(c, '\u{0000}'..='\u{001F}' | '\u{007F}')
}

/// The lowercased base of a MIME type, parameters dropped (`Text/Plain; x=y` → `text/plain`).
///
/// Shared by every module that classifies a stored type (`baseType` / `normalizeType` in
/// TS).
#[must_use]
pub fn base_mime_type(mime_type: &str) -> String {
    let base = mime_type.split(';').next().unwrap_or_default();
    js_trim(base).to_lowercase()
}

/// zod v4's default message for a too-long string, kept so API errors read the same.
fn too_long(max: usize) -> AppError {
    AppError::bad_request(format!("Too big: expected string to have <={max} characters"))
}

/// Normalise a virtual folder path to the canonical `/a/b` form (root = `/`).
///
/// Turns backslashes into slashes, collapses duplicate slashes, strips control characters,
/// trims segments and drops `.`. Returns `None` for `..`, a segment over 128 UTF-16 units or
/// more than 32 segments.
#[must_use]
pub fn normalize_folder_path(input: &str) -> Option<String> {
    let unified = input.replace('\\', "/");
    let mut segments: Vec<String> = Vec::new();
    for raw in unified.split('/') {
        let stripped: String = raw.chars().filter(|c| !is_control(*c)).collect();
        let segment = js_trim(&stripped);
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." || utf16_len(segment) > MAX_SEGMENT {
            return None;
        }
        segments.push(segment.to_owned());
    }
    if segments.len() > MAX_DEPTH {
        return None;
    }
    Some(format!("/{}", segments.join("/")))
}

/// Validate and normalise a folder path from a request (`folderPathSchema`).
pub fn folder_path_param(input: &str) -> Result<String, AppError> {
    if utf16_len(input) > 2048 {
        return Err(too_long(2048));
    }
    normalize_folder_path(input).ok_or_else(|| AppError::bad_request("Invalid folder path"))
}

/// Sanitise a user-visible file name: control characters removed, runs of `/` turned into
/// `_`, trimmed, at most 255 UTF-16 units. Backslashes are kept.
#[must_use]
pub fn sanitize_display_name(input: &str) -> String {
    truncate_utf16(js_trim(&strip_separators(input)), 255).to_owned()
}

/// Control characters removed, then every run of `/` turned into one `_`
/// (`.replace(CONTROL_CHARS, "").replace(/[\/]+/g, "_")`), shared with the ZIP namer.
pub(crate) fn strip_separators(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut in_slashes = false;
    for c in input.chars().filter(|c| !is_control(*c)) {
        if c == '/' {
            if !in_slashes {
                out.push('_');
            }
            in_slashes = true;
        } else {
            out.push(c);
            in_slashes = false;
        }
    }
    out
}

/// Validate and sanitise a display name from a request (`displayNameSchema`).
pub fn display_name_param(input: &str) -> Result<String, AppError> {
    if utf16_len(input) > 1024 {
        return Err(too_long(1024));
    }
    let name = sanitize_display_name(input);
    if name.is_empty() {
        return Err(AppError::bad_request("Name is required"));
    }
    Ok(name)
}

/// Validate and sanitise a folder name from a request (`folderNameSchema` in
/// `actions/folders.ts`): display-name rules, then at most 128 UTF-16 units, never `.`/`..`.
pub fn folder_name_param(input: &str) -> Result<String, AppError> {
    if utf16_len(input) > 256 {
        return Err(too_long(256));
    }
    let sanitized = sanitize_display_name(input);
    let name = truncate_utf16(&sanitized, MAX_SEGMENT);
    if name.is_empty() {
        return Err(AppError::bad_request("Folder name is required"));
    }
    if name == "." || name == ".." {
        return Err(AppError::bad_request("Invalid folder name"));
    }
    Ok(name.to_owned())
}

/// Whether `b` may appear in a MIME type or subtype after its first character.
const fn is_mime_char(b: u8) -> bool {
    b.is_ascii_lowercase()
        || b.is_ascii_digit()
        || matches!(b, b'!' | b'#' | b'$' | b'&' | b'^' | b'_' | b'.' | b'+' | b'-')
}

/// One side of `type/subtype`: `[a-z0-9][a-z0-9!#$&^_.+-]*`.
fn is_mime_token(token: &str) -> bool {
    let bytes = token.as_bytes();
    bytes
        .first()
        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && bytes.iter().all(|b| is_mime_char(*b))
}

/// Validate a declared MIME type (`mimeTypeSchema`): at most 127 UTF-16 units, parameters
/// dropped, lowercased, then `type/subtype` of RFC 6838 token characters.
pub fn mime_type_param(input: &str) -> Result<String, AppError> {
    if utf16_len(input) > 127 {
        return Err(too_long(127));
    }
    let mime = base_mime_type(input);
    match mime.split_once('/') {
        Some((kind, subtype)) if is_mime_token(kind) && is_mime_token(subtype) => Ok(mime),
        _ => Err(AppError::bad_request("Invalid MIME type")),
    }
}

/// Split a file name into base and extension (`report.final.pdf` → `report.final` +
/// `.pdf`). A leading dot belongs to the base, so `.gitkeep` has no extension.
#[must_use]
pub fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    }
}

/// First `base (n).ext` not in `taken`, for "keep both" on a name conflict
/// (`report.pdf` → `report (1).pdf`). Shortens the base to stay within the 255-unit
/// display-name limit.
#[must_use]
pub fn next_free_name<S: BuildHasher>(name: &str, taken: &HashSet<String, S>) -> String {
    let (base, ext) = split_extension(name);
    let mut n: u64 = 1;
    loop {
        let suffix = format!(" ({n}){ext}");
        let keep = 255usize.saturating_sub(utf16_len(&suffix)).max(1);
        let candidate = format!("{}{suffix}", truncate_utf16(base, keep));
        if !taken.contains(&candidate) {
            return candidate;
        }
        n += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppErrorCode;

    fn err_message(result: Result<String, AppError>) -> String {
        let err = result.unwrap_err();
        assert_eq!(err.code(), AppErrorCode::BadRequest);
        err.message().to_owned()
    }

    #[test]
    fn normalizes_folder_paths() {
        let x128 = format!("/{}", "x".repeat(128));
        let cases: &[(&str, &str)] = &[
            ("", "/"),
            ("/", "/"),
            ("///", "/"),
            (".", "/"),
            ("a", "/a"),
            ("/a/b", "/a/b"),
            ("a/b/", "/a/b"),
            ("//a//b//", "/a/b"),
            ("/a/./b/.", "/a/b"),
            ("  a  /  b  ", "/a/b"),
            ("\\a\\b", "/a/b"),
            ("a\\b/c", "/a/b/c"),
            ("/a\u{0000}b/c\u{001f}", "/ab/c"),
            ("/a\u{007f}/b", "/a/b"),
            ("/Résumé/日本語/📁", "/Résumé/日本語/📁"),
            ("/...", "/..."),
            ("/a..b", "/a..b"),
            (&x128, &x128),
            ("/\u{FEFF}a\u{FEFF}", "/a"),
        ];
        for (input, expected) in cases {
            assert_eq!(
                normalize_folder_path(input).as_deref(),
                Some(*expected),
                "{input:?}"
            );
        }
    }

    #[test]
    fn rejects_bad_folder_paths() {
        let x129 = format!("/{}", "x".repeat(129));
        let emoji65 = format!("/{}", "📁".repeat(65));
        for input in [
            "..",
            "../etc",
            "/a/../b",
            "/a/..",
            "..\\windows",
            "/a/ .. /b",
            "/a/.\u{0000}./b",
            &x129,
            &emoji65,
        ] {
            assert_eq!(normalize_folder_path(input), None, "{input:?}");
        }
    }

    #[test]
    fn folder_depth_limit() {
        let seg = |n: usize| (0..n).map(|i| format!("d{i}")).collect::<Vec<_>>().join("/");
        assert_eq!(normalize_folder_path(&seg(32)), Some(format!("/{}", seg(32))));
        assert_eq!(normalize_folder_path(&seg(33)), None);
        let deep = (0..32).map(|i| format!("d{i}")).collect::<Vec<_>>().join("//./");
        assert!(normalize_folder_path(&deep).is_some());
    }

    #[test]
    fn folder_path_param_messages() {
        assert_eq!(folder_path_param("a//b/").unwrap(), "/a/b");
        assert_eq!(err_message(folder_path_param("../x")), "Invalid folder path");
        assert_eq!(
            err_message(folder_path_param(&format!("/{}", "a/".repeat(1025)))),
            "Too big: expected string to have <=2048 characters"
        );
    }

    #[test]
    fn sanitizes_display_names() {
        let cases: &[(&str, &str)] = &[
            ("report.pdf", "report.pdf"),
            ("  spaced.txt  ", "spaced.txt"),
            ("a/b/c.txt", "a_b_c.txt"),
            ("a///b", "a_b"),
            ("../../etc/passwd", ".._.._etc_passwd"),
            ("tab\there\nnew", "tabherenew"),
            ("\u{0000}\u{001f}\u{007f}", ""),
            ("back\\slash", "back\\slash"),
            ("日本語ファイル.txt", "日本語ファイル.txt"),
            ("", ""),
            ("a/\u{0001}/b", "a_b"),
        ];
        for (input, expected) in cases {
            assert_eq!(sanitize_display_name(input), *expected, "{input:?}");
        }
        assert_eq!(
            sanitize_display_name(&format!("  {}", "n".repeat(300))),
            "n".repeat(255)
        );
        assert_eq!(
            sanitize_display_name(&format!("{}📁", "n".repeat(254))),
            "n".repeat(254)
        );
    }

    #[test]
    fn display_name_param_rules() {
        assert_eq!(display_name_param(" a/b.txt ").unwrap(), "a_b.txt");
        for input in ["", "   ", "\u{0000}\n\t"] {
            assert_eq!(err_message(display_name_param(input)), "Name is required");
        }
        assert!(display_name_param(&"x".repeat(1025)).is_err());
        assert_eq!(display_name_param(&"x".repeat(1024)).unwrap().len(), 255);
    }

    #[test]
    fn folder_name_param_rules() {
        assert_eq!(folder_name_param(" Q3 / plans ").unwrap(), "Q3 _ plans");
        assert_eq!(folder_name_param(&"f".repeat(200)).unwrap(), "f".repeat(128));
        assert_eq!(err_message(folder_name_param(" \t")), "Folder name is required");
        assert_eq!(err_message(folder_name_param(" .. ")), "Invalid folder name");
        assert_eq!(err_message(folder_name_param(".")), "Invalid folder name");
        assert!(folder_name_param(&"f".repeat(257)).is_err());
    }

    #[test]
    fn mime_type_param_rules() {
        let ok: &[(&str, &str)] = &[
            ("text/plain", "text/plain"),
            ("Text/HTML", "text/html"),
            ("text/plain; charset=utf-8", "text/plain"),
            ("  application/json  ", "application/json"),
            (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ),
            ("image/svg+xml", "image/svg+xml"),
            ("application/x-7z-compressed", "application/x-7z-compressed"),
        ];
        for (input, expected) in ok {
            assert_eq!(mime_type_param(input).unwrap(), *expected, "{input:?}");
        }
        for input in [
            "",
            "text",
            "text/",
            "/plain",
            "text/plain/extra",
            "text /plain",
            "-text/plain",
            "text/<script>",
            "téxt/plain",
            "; charset=utf-8",
        ] {
            assert!(mime_type_param(input).is_err(), "{input:?}");
        }
        assert_eq!(err_message(mime_type_param("nope")), "Invalid MIME type");
        assert!(mime_type_param(&format!("a/{}", "b".repeat(126))).is_err());
        assert!(mime_type_param(&format!("a/{}", "b".repeat(125))).is_ok());
    }

    #[test]
    fn splits_extensions() {
        assert_eq!(split_extension("report.final.pdf"), ("report.final", ".pdf"));
        assert_eq!(split_extension(".gitkeep"), (".gitkeep", ""));
        assert_eq!(split_extension("README"), ("README", ""));
        assert_eq!(split_extension("trailing."), ("trailing", "."));
    }

    #[test]
    fn next_free_names() {
        let taken: HashSet<String> = ["report.pdf", "report (1).pdf"].map(String::from).into();
        assert_eq!(next_free_name("report.pdf", &taken), "report (2).pdf");
        assert_eq!(next_free_name("README", &HashSet::new()), "README (1)");
        let long = format!("{}.txt", "a".repeat(260));
        let name = next_free_name(&long, &HashSet::new());
        assert_eq!(utf16_len(&name), 255);
        assert!(name.ends_with(" (1).txt"));
    }

    #[test]
    fn js_string_helpers() {
        assert_eq!(js_trim("\u{FEFF} a \u{3000}"), "a");
        assert_eq!(js_trim("\u{0085}a"), "\u{0085}a");
        assert_eq!(utf16_len("a📁"), 3);
        assert_eq!(truncate_utf16("a📁b", 2), "a");
        assert_eq!(truncate_utf16("a📁b", 3), "a📁");
        assert_eq!(base_mime_type(" IMAGE/PNG ; q=1"), "image/png");
        assert_eq!(base_mime_type(""), "");
    }
}
