//! Access control: resolver, folder inheritance, cache, SQL mirror, write gates (R3).

pub mod cache;
pub mod folders;
pub mod resolve;

#[cfg(test)]
mod testing;

pub use cache::{access_for, invalidate, require, require_contributor};
pub use folders::{FolderAccess, assert_can_upload, folder_access};
pub use resolve::{AccessContext, AccessFile, AccessUser, GrantSet, max_level, resolve_access};
