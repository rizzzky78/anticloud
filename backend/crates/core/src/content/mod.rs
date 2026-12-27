//! File content services behind the byte routes (R4.3, R4.4; ports of the route handlers under
//! `app/api/files/**`, `app/api/jobs/[id]/download`, `app/api/avatars` and
//! `app/api/account/avatar`, plus `replaceFileContent` / `pruneVersions` of `lib/versions.ts`).
//!
//! Every loader here answers "may this caller receive these bytes?" with `None` for missing,
//! foreign, locked or expired content alike, so routes can answer the same `404` for all of
//! them (no existence enumeration). Writers stream through [`crate::storage::Storage`], so
//! memory stays bounded whatever the upload size.

mod avatar;
mod read;
mod upload;

pub use avatar::{AVATAR_MAX_BYTES, check_avatar_request, clear_avatar, set_avatar};
pub use read::{
    ArchiveDownload, PREVIEW_ORIGINAL_MAX_BYTES, avatar_key, job_archive, permanent_file, readable_file,
    readable_version,
};
pub use upload::{
    ContentSwap, MAX_UPLOAD_BYTES, NewUpload, ReplaceRequest, ReplacedFile, StoredUpload, ThumbnailTarget,
    UploadMeta, UploadedFile, after_content_change, ingest_upload, parse_content_length, prune_versions,
    queue_scan, queue_thumbnail, replace_file, replace_file_content, upload_file,
};
