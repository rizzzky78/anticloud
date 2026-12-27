//! Access control: resolver, folder inheritance, cache, SQL mirror, write gates (R3).

pub mod cache;
pub mod folders;
pub mod resolve;
pub mod sql;
pub mod write;

#[cfg(test)]
pub(crate) mod testing;

pub use cache::{access_for, invalidate, require, require_contributor};
pub use folders::{FolderAccess, assert_can_upload, folder_access};
pub use resolve::{AccessContext, AccessFile, AccessUser, GrantSet, max_level, resolve_access};
pub use sql::{filter_accessible, filter_managed, push_accessible_files, push_managed_files};
pub use write::{assert_edit_access, assert_not_read_only, assert_write_access};
