//! Streaming ZIP writer and entry naming (R7/W1-D; port of `lib/zip-stream.ts`,
//! `lib/zip-names.ts`).
//!
//! [`stream_objects`] writes stored objects into a ZIP as the client reads it, so a 5000-file
//! folder never sits in memory. Entries are *stored* (no compression): blobs are usually
//! already-compressed media, and deflate would only burn CPU.

use std::collections::{HashMap, HashSet};
use std::io;
use std::pin::Pin;

use async_zip::base::write::ZipFileWriter;
use async_zip::{Compression, ZipDateTimeBuilder, ZipEntryBuilder};
use bytes::Bytes;
use chrono::{Datelike, Timelike, Utc};
use futures::{AsyncWriteExt as _, Stream, StreamExt as _};
use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, utf8_percent_encode};
use tokio::io::DuplexStream;
use tokio_util::io::ReaderStream;

use crate::paths::{js_trim, split_extension, strip_separators};
use crate::storage::Storage;

/// Buffer between the archive writer and the response; bounds memory per download.
const PIPE_BYTES: usize = 64 * 1024;

/// A streamed archive body.
pub type ZipStream = Pin<Box<dyn Stream<Item = io::Result<Bytes>> + Send>>;

/// One stored object to put into an archive.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ZipEntrySource {
    /// File name shown to the user (sanitised and de-duplicated per directory).
    pub display_name: String,
    /// MinIO key of the content.
    pub object_key: String,
    /// Directory inside the archive (`""` for the top level).
    pub dir: String,
}

/// `a/../b//c` → `a/b/c`, each segment without separators, control characters or leading
/// dots (`safeDir`), so a stored path can never climb out of the archive.
fn safe_dir(dir: &str) -> String {
    dir.split('/')
        .map(|segment| {
            let cleaned: String = segment
                .chars()
                .filter(|c| !(*c <= '\u{1f}' || *c == '\u{7f}' || *c == '\\'))
                .collect();
            js_trim(cleaned.trim_start_matches('.')).to_owned()
        })
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

fn to_io(err: async_zip::error::ZipError) -> io::Error {
    io::Error::other(err)
}

/// Write every entry into the archive; objects that cannot be opened are skipped (logged),
/// like `addObject` returning false.
async fn write_archive(storage: &Storage, entries: Vec<ZipEntrySource>, out: DuplexStream) -> io::Result<()> {
    let mut zip = ZipFileWriter::with_tokio(out);
    let now = Utc::now();
    let stamp = ZipDateTimeBuilder::new()
        .year(now.year())
        .month(now.month())
        .day(now.day())
        .hour(now.hour())
        .minute(now.minute())
        .second(now.second())
        .build();
    let mut namers: HashMap<String, ZipNamer> = HashMap::new();
    for entry in entries {
        let folder = safe_dir(&entry.dir);
        let mut body = match storage.get_stream(&entry.object_key, None).await {
            Ok(body) => body,
            Err(err) => {
                tracing::error!(key = %entry.object_key, error = ?err.source_error(), "zip entry skipped");
                continue;
            }
        };
        let name = namers
            .entry(folder.clone())
            .or_default()
            .entry_name(&entry.display_name);
        let path = if folder.is_empty() {
            name
        } else {
            format!("{folder}/{name}")
        };
        let builder = ZipEntryBuilder::new(path.into(), Compression::Stored)
            .unix_permissions(0o644)
            .last_modification_date(stamp);
        let mut writer = zip.write_entry_stream(builder).await.map_err(to_io)?;
        while let Some(chunk) = body.next().await {
            writer.write_all(&chunk.map_err(io::Error::other)?).await?;
        }
        writer.close().await.map_err(to_io)?;
    }
    zip.close().await.map_err(to_io)?;
    Ok(())
}

/// Stream a ZIP of stored objects with backpressure (`zipObjects`).
///
/// The archive is written on its own task into a bounded pipe the response reads from. A
/// failure mid-archive ends the stream with an error, so the client's download fails instead
/// of completing with a truncated file; a client that goes away stops the writer.
pub fn stream_objects(storage: Storage, entries: Vec<ZipEntrySource>) -> ZipStream {
    let (reader, writer) = tokio::io::duplex(PIPE_BYTES);
    let (failed_tx, failed_rx) = tokio::sync::oneshot::channel::<io::Error>();
    tokio::spawn(async move {
        if let Err(err) = write_archive(&storage, entries, writer).await {
            tracing::error!(error = %err, "zip archive failed");
            let _ = failed_tx.send(err);
        }
    });
    let failure = futures::stream::once(async move { failed_rx.await.ok() })
        .filter_map(|err| async move { err.map(Err) });
    Box::pin(ReaderStream::new(reader).chain(failure))
}

/// Bytes `encodeURIComponent` leaves alone besides ASCII alphanumerics.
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

/// `attachment; filename="<ascii>.zip"; filename*=UTF-8''<encoded>.zip` for an archive name,
/// as the share ZIP route builds it (every non-printable-ASCII UTF-16 unit becomes `_`).
#[must_use]
pub fn zip_content_disposition(name: &str) -> String {
    let ascii: String = name
        .encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(b'"' | b'\\') => '_',
            Ok(b) if (0x20..=0x7e).contains(&b) => char::from(b),
            _ => '_',
        })
        .collect();
    format!(
        "attachment; filename=\"{ascii}.zip\"; filename*=UTF-8''{}.zip",
        utf8_percent_encode(name, URI_COMPONENT)
    )
}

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
    fn archive_dirs_and_names_are_safe() {
        assert_eq!(safe_dir("a/../b//c"), "a/b/c");
        assert_eq!(safe_dir("..\\x/.hidden/\u{1}y"), "x/hidden/y");
        assert_eq!(safe_dir(""), "");
        assert_eq!(
            zip_content_disposition("Fotos 2026 ✨"),
            "attachment; filename=\"Fotos 2026 _.zip\"; filename*=UTF-8''Fotos%202026%20%E2%9C%A8.zip"
        );
        assert_eq!(
            zip_content_disposition("a\"b😀"),
            "attachment; filename=\"a_b__.zip\"; filename*=UTF-8''a%22b%F0%9F%98%80.zip"
        );
    }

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
