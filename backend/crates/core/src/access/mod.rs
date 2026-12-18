//! Access control: resolver, folder inheritance, cache, SQL mirror, write gates (R3).

pub mod folders;
pub mod resolve;

pub use resolve::{AccessContext, AccessFile, AccessUser, GrantSet, max_level, resolve_access};
