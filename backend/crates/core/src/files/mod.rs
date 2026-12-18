//! File listings, metadata and lifecycle services (R5).
//!
//! Each submodule ports one TS area and keeps its result shapes, so the R12 client wrapper
//! hands components exactly what the server actions returned.

pub mod compress;
pub mod hooks;
pub mod index;
pub mod lifecycle;
pub mod list;
pub mod meta;
pub mod mutate;
pub mod usage;

#[cfg(test)]
mod scenarios;

pub use list::{FileBucket, FileListEntry, FilePage, FileSort, SortDir};

use chrono::{DateTime, NaiveDateTime, Utc};
use serde::Serialize;

use crate::access::AccessUser;
use crate::audit::{self, AuditAction, AuditEntry, AuditTarget};
use crate::model::Role;

/// The signed-in caller of a mutation: who acts, with which role and name (notification
/// text), from which address (audit).
#[derive(Debug, Clone, Copy)]
pub struct Actor<'a> {
    /// User id.
    pub id: &'a str,
    /// System role.
    pub role: Role,
    /// Display name.
    pub name: &'a str,
    /// Trusted client address (`"unknown"` when absent).
    pub ip: &'a str,
}

impl Actor<'_> {
    /// The resolver's view of the caller.
    #[must_use]
    pub const fn access(&self) -> AccessUser<'_> {
        AccessUser {
            id: self.id,
            role: self.role,
        }
    }
}

/// `{ fileId }`, the result of most file mutations.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileIdResult {
    /// The file.
    pub file_id: String,
}

impl FileIdResult {
    /// Wrap an id.
    #[must_use]
    pub fn new(file_id: &str) -> Self {
        Self {
            file_id: file_id.to_owned(),
        }
    }
}

/// `Date.prototype.toISOString()` of a naive UTC timestamp (`2026-01-02T03:04:05.678Z`).
#[must_use]
pub fn iso(ts: NaiveDateTime) -> String {
    ts.and_utc().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}

/// Parse an ISO-8601 instant into naive UTC; `None` when it is not one.
#[must_use]
pub fn parse_iso(value: &str) -> Option<NaiveDateTime> {
    DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|t| t.with_timezone(&Utc).naive_utc())
}

/// Record an audit entry on behalf of `actor` (TS fills actor and IP from the ambient
/// request; Rust passes them explicitly).
pub(crate) async fn audit_as(
    db: &sqlx::PgPool,
    actor: &Actor<'_>,
    action: AuditAction,
    target: AuditTarget,
    target_id: &str,
    metadata: Option<serde_json::Value>,
) {
    let mut entry = AuditEntry::new(action)
        .actor(actor.id)
        .target(target, target_id)
        .ip(actor.ip);
    if let Some(metadata) = metadata {
        entry = entry.metadata(metadata);
    }
    audit::record(db, entry).await;
}
