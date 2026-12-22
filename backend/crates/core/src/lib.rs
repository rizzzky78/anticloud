//! Anticloud backend core.
//!
//! Infrastructure handles and every domain service live here, free of HTTP types, so the
//! `api` and `worker` binaries stay thin adapters (`RUST_MIGRATION.md` §5, §7.1). Modules are
//! declared up front so parallel work packages never collide on this file.

pub mod access;
pub mod admin;
pub mod audit;
pub mod auth_bridge;
pub mod bulk_download;
pub mod cache;
pub mod checksum;
pub mod clamav;
pub mod client_ip;
pub mod compression;
pub mod config;
pub mod content;
pub mod content_headers;
pub mod crypto;
pub mod ctx;
pub mod db;
pub mod drive;
pub mod duplicates;
pub mod email;
pub mod error;
pub mod file_password;
pub mod files;
pub mod folders;
pub mod groups;
pub mod ids;
pub mod jobs;
pub mod maintenance;
pub mod mentions;
pub mod metrics;
pub mod model;
pub mod notes;
pub mod notifications;
pub mod notify;
pub mod ops;
pub mod paths;
pub mod preview_kind;
pub mod previews;
pub mod quarantine;
pub mod quota;
pub mod rate_limit;
pub mod realtime;
pub mod redis;
pub mod scan;
pub mod search;
pub mod session;
pub mod share_links;
pub mod shares;
pub mod shutdown;
pub mod sniff;
pub mod stars;
pub mod storage;
pub mod tags;
pub mod telemetry;
pub mod versions;
pub mod zip;
