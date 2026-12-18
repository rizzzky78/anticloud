//! Antivirus scan state rules and servability gate (R4.2; port of `lib/scan.ts`).
//!
//! Content is scanned by the worker after it lands in storage, and a verdict is keyed by the
//! object key, so it follows the binary between `File` and `FileVersion` rows. This module
//! holds what every byte route shares: the initial status of new content, the live scan
//! phase shown in the UI, and the gate (phase 25, D2–D6):
//!
//! - `INFECTED` is blocked for everyone, also after scanning was switched off (D3, D6).
//! - `PENDING` / `FAILED` are blocked in strict mode for everyone but the uploader, and only
//!   while scanning is on, so a removed scanner never strands content (D2, D6).
//! - `CLEAN`, `SKIPPED` and `NULL` (never scanned) are served (D4, D5).
//!
//! Queueing a scan (`queueScan`) belongs to the job producer in `core::jobs` (R9.1).

use ::redis::AsyncCommands;

use crate::config::Config;
use crate::error::{AppError, AppResult};
use crate::model::{File, FileVersion, ScanStatus};
use crate::redis::{Namespace, RedisHandle, key};

/// Lifetime of a scan-phase marker: outlives a scan (`CLAMAV_SCAN_TIMEOUT_MS`) and the longest
/// retry backoff (15 min).
const SCAN_PHASE_TTL_SECONDS: u64 = 30 * 60;

/// The configuration the gate depends on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScanPolicy {
    /// A clamd host is configured (`CLAMAV_HOST`).
    pub enabled: bool,
    /// `CLAMAV_STRICT`: unscanned content is served only to its uploader.
    pub strict: bool,
}

impl From<&Config> for ScanPolicy {
    fn from(config: &Config) -> Self {
        Self {
            enabled: config.clamav_enabled(),
            strict: config.clamav_strict,
        }
    }
}

/// Scan status for a row that just received new content (`initialScanStatus`): `PENDING`
/// while scanning is on, `NULL` (never scanned) otherwise.
#[must_use]
pub fn initial_scan_status(policy: ScanPolicy) -> Option<ScanStatus> {
    policy.enabled.then_some(ScanStatus::Pending)
}

/// The scan facts the gate needs about one binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScannedContent<'a> {
    /// Verdict of the binary; `None` = never scanned.
    pub scan_status: Option<ScanStatus>,
    /// Who uploaded this binary.
    pub uploader_id: Option<&'a str>,
}

impl<'a> From<&'a File> for ScannedContent<'a> {
    /// Current content of a file: uploaded by `contentUploadedById`, else the owner.
    fn from(file: &'a File) -> Self {
        Self {
            scan_status: file.scan_status,
            uploader_id: file
                .content_uploaded_by_id
                .as_deref()
                .or(file.owner_id.as_deref()),
        }
    }
}

impl<'a> From<&'a FileVersion> for ScannedContent<'a> {
    fn from(version: &'a FileVersion) -> Self {
        Self {
            scan_status: version.scan_status,
            uploader_id: version.uploaded_by_id.as_deref(),
        }
    }
}

/// Why content may not be served.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanBlock {
    /// Flagged by the scanner (`423 INFECTED`).
    Infected,
    /// Not scanned yet in strict mode (`423 SCAN_PENDING`).
    ScanPending,
}

/// Whether a viewer may receive the bytes of this content (`scanBlock`); `None` = serve.
#[must_use]
pub fn scan_block(
    policy: ScanPolicy,
    content: ScannedContent<'_>,
    viewer_id: Option<&str>,
) -> Option<ScanBlock> {
    match content.scan_status {
        Some(ScanStatus::Infected) => Some(ScanBlock::Infected),
        Some(ScanStatus::Pending | ScanStatus::Failed) if policy.enabled && policy.strict => {
            let is_uploader = viewer_id.is_some_and(|v| Some(v) == content.uploader_id);
            (!is_uploader).then_some(ScanBlock::ScanPending)
        }
        _ => None,
    }
}

/// `scan_block` as an error: `423 INFECTED` or `423 SCAN_PENDING` (`assertServable`).
pub fn assert_servable(
    policy: ScanPolicy,
    content: ScannedContent<'_>,
    viewer_id: Option<&str>,
) -> AppResult<()> {
    match scan_block(policy, content, viewer_id) {
        Some(ScanBlock::Infected) => Err(AppError::infected()),
        Some(ScanBlock::ScanPending) => Err(AppError::scan_pending()),
        None => Ok(()),
    }
}

/// Where a `PENDING` scan stands, for live status in the UI. clamd reports no progress, so
/// this is the job's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, utoipa::ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum ScanPhase {
    /// Waiting in the scan lane (also: nothing recorded).
    Queued,
    /// Being scanned now.
    Scanning,
    /// Waiting to retry after a failed attempt.
    Retrying,
}

impl ScanPhase {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Scanning => "scanning",
            Self::Retrying => "retrying",
        }
    }
}

/// Redis key of the phase marker: `job:scan:phase:<objectKey>`.
fn scan_phase_key(object_key: &str) -> String {
    key(Namespace::Job, &[&"scan", &"phase", &object_key])
}

/// Record (or with `None`, clear) the phase of a scan (`setScanPhase`). Best-effort: the
/// marker only drives status text, so a Redis error is logged and never fails the scan.
pub async fn set_scan_phase(redis: &RedisHandle, object_key: &str, phase: Option<ScanPhase>) {
    let key = scan_phase_key(object_key);
    let mut conn = redis.conn();
    let result: Result<(), _> = match phase {
        Some(phase) => conn.set_ex(&key, phase.as_str(), SCAN_PHASE_TTL_SECONDS).await,
        None => conn.del(&key).await,
    };
    if let Err(err) = result {
        tracing::warn!(error = %err, "failed to record scan phase");
    }
}

/// Current phase of a `PENDING` scan (`getScanPhase`); `Queued` when nothing is recorded or
/// Redis is unreachable.
pub async fn get_scan_phase(redis: &RedisHandle, object_key: &str) -> ScanPhase {
    let value: Option<String> = redis.conn().get(scan_phase_key(object_key)).await.unwrap_or(None);
    match value.as_deref() {
        Some("scanning") => ScanPhase::Scanning,
        Some("retrying") => ScanPhase::Retrying,
        _ => ScanPhase::Queued,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATUSES: [Option<ScanStatus>; 6] = [
        None,
        Some(ScanStatus::Pending),
        Some(ScanStatus::Clean),
        Some(ScanStatus::Infected),
        Some(ScanStatus::Skipped),
        Some(ScanStatus::Failed),
    ];

    /// The phase 25 D2–D6 matrix: status × scanning on/off × strict × viewer.
    #[test]
    fn gate_matrix_follows_phase_25() {
        for status in STATUSES {
            for enabled in [true, false] {
                for strict in [true, false] {
                    for viewer in [Some("uploader"), Some("someone-else"), None] {
                        let policy = ScanPolicy { enabled, strict };
                        let content = ScannedContent {
                            scan_status: status,
                            uploader_id: Some("uploader"),
                        };
                        let awaiting = matches!(status, Some(ScanStatus::Pending | ScanStatus::Failed));
                        let expected = if status == Some(ScanStatus::Infected) {
                            Some(ScanBlock::Infected)
                        } else if awaiting && enabled && strict && viewer != Some("uploader") {
                            Some(ScanBlock::ScanPending)
                        } else {
                            None
                        };
                        assert_eq!(
                            scan_block(policy, content, viewer),
                            expected,
                            "{status:?} enabled={enabled} strict={strict} viewer={viewer:?}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn unknown_uploader_never_matches_an_anonymous_viewer() {
        let policy = ScanPolicy {
            enabled: true,
            strict: true,
        };
        let content = ScannedContent {
            scan_status: Some(ScanStatus::Pending),
            uploader_id: None,
        };
        assert_eq!(scan_block(policy, content, None), Some(ScanBlock::ScanPending));
    }

    #[test]
    fn assert_servable_maps_to_423_codes() {
        let policy = ScanPolicy {
            enabled: true,
            strict: true,
        };
        let infected = ScannedContent {
            scan_status: Some(ScanStatus::Infected),
            uploader_id: Some("u"),
        };
        let pending = ScannedContent {
            scan_status: Some(ScanStatus::Pending),
            uploader_id: Some("u"),
        };
        let clean = ScannedContent {
            scan_status: Some(ScanStatus::Clean),
            uploader_id: Some("u"),
        };
        assert_eq!(
            assert_servable(policy, infected, Some("u")).unwrap_err().code(),
            crate::error::AppErrorCode::Infected
        );
        assert_eq!(
            assert_servable(policy, pending, Some("x")).unwrap_err().code(),
            crate::error::AppErrorCode::ScanPending
        );
        assert!(assert_servable(policy, pending, Some("u")).is_ok());
        assert!(assert_servable(policy, clean, None).is_ok());
    }

    #[test]
    fn initial_status_and_phase_key() {
        assert_eq!(
            initial_scan_status(ScanPolicy {
                enabled: true,
                strict: false
            }),
            Some(ScanStatus::Pending)
        );
        assert_eq!(
            initial_scan_status(ScanPolicy {
                enabled: false,
                strict: true
            }),
            None
        );
        assert_eq!(
            scan_phase_key("files/2026/01/01/x"),
            "job:scan:phase:files/2026/01/01/x"
        );
    }
}
