//! Share links (R7.4/R7.5; port of `lib/share-links.ts`, `lib/share-folders.ts` and
//! `actions/share-links.ts`).
//!
//! A link is a bearer token for one file (FILE), a folder subtree (FOLDER) or an upload drop
//! box into a folder (REQUEST). `share_link.token` holds SHA-256 of the URL token, and the URL
//! token is an HMAC of `tokenNonce`, so a database dump alone cannot be turned into working
//! links (`RUST_MIGRATION.md` §6). Gated links (password, emailed code, view cap) are opened
//! once per browser and remembered with an HMAC grant cookie.

mod activity;
mod folder_links;
mod manage;
mod public;
mod resolve;
mod upload;

pub use activity::{AccessRecord, coarse_ip, coarse_user_agent, record_share_access};
pub use folder_links::{
    FolderLinkListing, ListedFile, ListedFolder, MAX_DIR_FILES, MAX_ZIP_FILES, find_folder_link_file,
    list_folder_link_dir, relative_dir, resolve_link_dir,
};
pub use manage::{
    ControlsInput, CreateLinkInput, CreateTarget, LinkIdResult, LinkScope, ShareActivityItem,
    ShareByEmailInput, ShareByEmailResult, ShareLinkItem, create_share_link, list_share_links,
    regenerate_share_link, resend_share_email, revoke_share_link, share_by_email, share_link_activity,
    update_share_link,
};
pub use public::{
    GrantCookie, MAX_REQUEST_UPLOAD_BYTES, OpenInput, OpenOutcome, OtpCheck, PageQuery, PublicFile,
    PublicResult, PublicShareView, Refusal, ShareContentView, ShareGateInfo, SharedBytes, SharedZip, Visitor,
    issue_share_otp, mask_email, open_share_link, origin_for_host, public_share_view, send_share_otp,
    share_preview_kind, shared_file_bytes, shared_folder_zip, verify_share_otp,
};
pub use resolve::{
    GRANT_COOKIE_MAX_AGE, LinkCreator, LinkFolder, MAX_TOKEN_LEN, ResolvedLink, ShareAccess,
    ShareLinkFailure, consume_share_download, consume_share_view, has_grant, is_gated, link_url_token,
    resolve_share_link, share_access, share_url,
};
pub use upload::{RequestUploadHeaders, RequestUploaded, request_upload};
pub(crate) use manage::{Issues, is_email};
