//! Gzip derivative rules (R10.1; port of `lib/compression.ts`).
//!
//! W1-D ships the already-compressed table; the job handler lands with R10.

use crate::paths::base_mime_type;

/// Formats gzip cannot meaningfully shrink, copied verbatim from `COMPRESSED_TYPES`.
const COMPRESSED_TYPES: &[&str] = &[
    "application/gzip",
    "application/x-gzip",
    "application/zip",
    "application/x-7z-compressed",
    "application/x-rar-compressed",
    "application/vnd.rar",
    "application/x-bzip2",
    "application/x-xz",
    "application/zstd",
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/avif",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
];

/// True for formats that are already compressed, so a COMPRESSION job refuses them
/// instead of burning CPU on a same-size copy. Lossy audio and video count as compressed;
/// uncompressed WAV is the exception.
#[must_use]
pub fn is_already_compressed(mime_type: &str) -> bool {
    let t = base_mime_type(mime_type);
    COMPRESSED_TYPES.contains(&t.as_str())
        || t.starts_with("video/")
        || (t.starts_with("audio/") && t != "audio/wav" && t != "audio/x-wav")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn already_compressed() {
        for mime in COMPRESSED_TYPES.iter().copied().chain([
            "video/mp4",
            "video/x-matroska",
            "audio/mpeg",
            "audio/ogg",
            "APPLICATION/ZIP; foo=bar",
            " image/png ",
        ]) {
            assert!(is_already_compressed(mime), "{mime:?}");
        }
    }

    #[test]
    fn still_compressible() {
        for mime in [
            "audio/wav",
            "audio/x-wav",
            "text/plain",
            "application/json",
            "application/pdf",
            "image/bmp",
            "image/tiff",
            "image/svg+xml",
            "application/octet-stream",
            "application/msword",
            "",
        ] {
            assert!(!is_already_compressed(mime), "{mime:?}");
        }
    }
}
