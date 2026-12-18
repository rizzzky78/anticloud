//! Streaming ZIP writer and entry naming (R7/W1-D; port of `lib/zip-stream.ts`,
//! `lib/zip-names.ts`).
//!
//! W1-D ships the entry namer; the streaming writer lands with R7.

use std::collections::HashSet;

use crate::paths::{js_trim, split_extension, strip_separators};

/// Safe, unique entry names for one archive (`createZipNamer`).
///
/// Display names are user-controlled: path separators and control characters are
/// stripped (no zip-slip) and duplicates get a numbered suffix, so two `report.pdf` files
/// become `report.pdf` and `report (2).pdf`. Names compare case-insensitively.
#[derive(Debug, Default)]
pub struct ZipNamer {
    /// Lowercased names already handed out.
    used: HashSet<String>,
}

impl ZipNamer {
    /// A namer with no names used yet; one per archive.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// The entry name for the next file called `display_name`.
    ///
    /// TS quirk kept: leading dots are stripped before trimming, so `" .hidden"` keeps its
    /// dot (`.hidden`) while `".hidden"` becomes `hidden`.
    pub fn entry_name(&mut self, display_name: &str) -> String {
        let cleaned = clean(display_name);
        if self.used.insert(cleaned.to_lowercase()) {
            return cleaned;
        }
        let (base, ext) = split_extension(&cleaned);
        let mut n: u64 = 2;
        loop {
            let candidate = format!("{base} ({n}){ext}");
            if self.used.insert(candidate.to_lowercase()) {
                return candidate;
            }
            n += 1;
        }
    }
}

/// Control characters removed, runs of `/` turned into `_`, leading dots stripped,
/// trimmed; `file` when nothing is left.
fn clean(display_name: &str) -> String {
    let out = strip_separators(display_name);
    let cleaned = js_trim(out.trim_start_matches('.'));
    if cleaned.is_empty() {
        "file".to_owned()
    } else {
        cleaned.to_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_names() {
        for (input, expected) in [
            ("report.pdf", "report.pdf"),
            ("  padded.txt  ", "padded.txt"),
            ("a/b/c.txt", "a_b_c.txt"),
            ("../../etc/passwd", "_.._etc_passwd"),
            ("/abs/path.txt", "_abs_path.txt"),
            (".hidden", "hidden"),
            (" .hidden", ".hidden"),
            ("...", "file"),
            ("", "file"),
            ("   ", "file"),
            ("\u{0000}\u{001f}", "file"),
            ("new\nline.txt", "newline.txt"),
            ("日本語.txt", "日本語.txt"),
            ("back\\slash.txt", "back\\slash.txt"),
        ] {
            assert_eq!(ZipNamer::new().entry_name(input), expected, "{input:?}");
        }
    }

    #[test]
    fn de_duplicates() {
        let mut name = ZipNamer::new();
        assert_eq!(name.entry_name("report.pdf"), "report.pdf");
        assert_eq!(name.entry_name("report.pdf"), "report (2).pdf");
        assert_eq!(name.entry_name("report.pdf"), "report (3).pdf");

        let mut name = ZipNamer::new();
        assert_eq!(name.entry_name("Report.PDF"), "Report.PDF");
        assert_eq!(name.entry_name("report.pdf"), "report (2).pdf");

        let mut name = ZipNamer::new();
        assert_eq!(name.entry_name("README"), "README");
        assert_eq!(name.entry_name("README"), "README (2)");

        let mut name = ZipNamer::new();
        name.entry_name("archive.tar.gz");
        assert_eq!(name.entry_name("archive.tar.gz"), "archive.tar (2).gz");

        let mut name = ZipNamer::new();
        assert_eq!(name.entry_name("a (2).txt"), "a (2).txt");
        assert_eq!(name.entry_name("a.txt"), "a.txt");
        assert_eq!(name.entry_name("a.txt"), "a (3).txt");

        let mut name = ZipNamer::new();
        assert_eq!(name.entry_name(""), "file");
        assert_eq!(name.entry_name("..."), "file (2)");
    }

    #[test]
    fn namers_are_independent_and_never_repeat() {
        let (mut a, mut b) = (ZipNamer::new(), ZipNamer::new());
        assert_eq!(a.entry_name("x.txt"), "x.txt");
        assert_eq!(b.entry_name("x.txt"), "x.txt");

        let mut name = ZipNamer::new();
        let out: Vec<String> = (0..200).map(|_| name.entry_name("same.bin")).collect();
        let unique: HashSet<String> = out.iter().map(|n| n.to_lowercase()).collect();
        assert_eq!(unique.len(), 200);
        assert_eq!(out.last().map(String::as_str), Some("same (200).bin"));
    }
}
