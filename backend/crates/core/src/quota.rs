//! Storage usage and quota enforcement (R4.2; port of `lib/quota.ts`).
//!
//! Usage is the bytes of every file a user owns, live **and** in the recycle bin (both occupy
//! storage), plus the version history of those files. A user's `storageQuota` overrides
//! `DEFAULT_STORAGE_QUOTA_MB`; 0 means unlimited; SUPERADMIN is never limited.
//!
//! Usage is cached for [`USAGE_TTL_SECONDS`] under `usage:<userId>`: it is read on every upload
//! and aggregates every file the user owns. Writes that change the total (upload, replace,
//! compression, hard delete) call [`bust_storage_usage`]; the live/trash split may lag a soft
//! delete or restore by up to the TTL, as in TS.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use sqlx::{PgConnection, PgExecutor, PgPool};

use crate::cache::{del, get_json, set_json};
use crate::error::{AppError, AppResult};
use crate::model::Role;
use crate::redis::{Namespace, RedisHandle, key};

/// Seconds a computed usage stays cached.
pub const USAGE_TTL_SECONDS: u64 = 60;
const MIB: i64 = 1024 * 1024;

/// A user's storage usage in bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StorageUsage {
    /// Live files.
    pub live: i64,
    /// Recycle bin.
    pub trash: i64,
    /// Version history.
    pub versions: i64,
    /// Sum of the three.
    pub total: i64,
}

impl StorageUsage {
    fn new(live: i64, trash: i64, versions: i64) -> Self {
        Self {
            live,
            trash,
            versions,
            total: live.saturating_add(trash).saturating_add(versions),
        }
    }
}

/// Usage plus the effective quota.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuotaStatus {
    /// Current usage.
    pub usage: StorageUsage,
    /// Effective quota in bytes; `None` = unlimited.
    pub quota: Option<i64>,
}

/// Cached shape, identical to the TS `CachedUsage` (bigints as decimal strings).
#[derive(Debug, Serialize, Deserialize)]
struct CachedUsage {
    live: String,
    trash: String,
    versions: String,
}

fn usage_key(user_id: &str) -> String {
    key(Namespace::Usage, &[&user_id])
}

/// Advisory-lock class of quota checks (`pg_advisory_xact_lock(class, key)`).
const QUOTA_LOCK_CLASS: i32 = 0x0F02;

/// Aggregate the usage of `user_id` in one round trip.
async fn compute_storage_usage(db: impl PgExecutor<'_>, user_id: &str) -> AppResult<StorageUsage> {
    let row = sqlx::query!(
        r#"SELECT
            (SELECT COALESCE(SUM(f.size), 0) FROM "file" f
              WHERE f."ownerId" = $1 AND f."deletedAt" IS NULL)::bigint AS "live!",
            (SELECT COALESCE(SUM(f.size), 0) FROM "file" f
              WHERE f."ownerId" = $1 AND f."deletedAt" IS NOT NULL)::bigint AS "trash!",
            (SELECT COALESCE(SUM(v.size), 0) FROM file_version v JOIN "file" f ON f.id = v."fileId"
              WHERE f."ownerId" = $1)::bigint AS "versions!""#,
        user_id
    )
    .fetch_one(db)
    .await?;
    Ok(StorageUsage::new(row.live, row.trash, row.versions))
}

/// Usage of `user_id`, from the cache when fresh (`getStorageUsage`). A cache failure falls
/// back to computing; a failed cache write is ignored.
pub async fn get_storage_usage(db: &PgPool, redis: &RedisHandle, user_id: &str) -> AppResult<StorageUsage> {
    let cache_key = usage_key(user_id);
    let cached = get_json::<CachedUsage>(redis, &cache_key)
        .await
        .unwrap_or_else(|err| {
            tracing::debug!(error = ?err.source_error(), "usage cache read failed");
            None
        });
    if let Some(cached) = cached
        && let (Ok(live), Ok(trash), Ok(versions)) =
            (cached.live.parse(), cached.trash.parse(), cached.versions.parse())
    {
        return Ok(StorageUsage::new(live, trash, versions));
    }
    let usage = compute_storage_usage(db, user_id).await?;
    let record = CachedUsage {
        live: usage.live.to_string(),
        trash: usage.trash.to_string(),
        versions: usage.versions.to_string(),
    };
    if let Err(err) = set_json(redis, &cache_key, &record, Some(USAGE_TTL_SECONDS)).await {
        tracing::debug!(error = ?err.source_error(), "usage cache write failed");
    }
    Ok(usage)
}

/// Drop cached usage for the given owners (`bustStorageUsage`); `None`s and duplicates are
/// skipped. Best-effort: a Redis failure is logged, the TTL bounds the staleness.
pub async fn bust_storage_usage<'a>(
    redis: &RedisHandle,
    owner_ids: impl IntoIterator<Item = Option<&'a str>>,
) {
    let keys: Vec<String> = owner_ids
        .into_iter()
        .flatten()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(usage_key)
        .collect();
    let refs: Vec<&str> = keys.iter().map(String::as_str).collect();
    if let Err(err) = del(redis, &refs).await {
        tracing::warn!(error = ?err.source_error(), "failed to bust storage usage");
    }
}

/// Effective quota in bytes, `None` = unlimited (`effectiveQuota`). A per-user quota of 0 is
/// unlimited; without one, `DEFAULT_STORAGE_QUOTA_MB` applies (0 = unlimited).
#[must_use]
pub fn effective_quota(role: Role, storage_quota: Option<i64>, default_quota_mb: u64) -> Option<i64> {
    if role == Role::Superadmin {
        return None;
    }
    match storage_quota {
        Some(0) => None,
        Some(quota) => Some(quota),
        None if default_quota_mb > 0 => Some(
            i64::try_from(default_quota_mb)
                .unwrap_or(i64::MAX)
                .saturating_mul(MIB),
        ),
        None => None,
    }
}

/// Usage and effective quota of a user (`getQuotaStatus`); `404 User not found` when missing.
pub async fn get_quota_status(
    db: &PgPool,
    redis: &RedisHandle,
    default_quota_mb: u64,
    user_id: &str,
) -> AppResult<QuotaStatus> {
    let user = sqlx::query!(
        r#"SELECT role AS "role: Role", "storageQuota" AS storage_quota FROM "user" WHERE id = $1"#,
        user_id
    )
    .fetch_optional(db);
    let (user, usage) = tokio::join!(user, get_storage_usage(db, redis, user_id));
    let user = user?.ok_or_else(|| AppError::not_found("User not found"))?;
    Ok(QuotaStatus {
        usage: usage?,
        quota: effective_quota(user.role, user.storage_quota, default_quota_mb),
    })
}

/// Refuse with `400 BAD_REQUEST` when adding `additional_bytes` to the owner's storage would
/// exceed their quota (`assertWithinQuota`). Unowned files and unlimited users always pass.
pub async fn assert_within_quota(
    db: &PgPool,
    redis: &RedisHandle,
    default_quota_mb: u64,
    owner_id: Option<&str>,
    additional_bytes: i64,
) -> AppResult<()> {
    let Some(owner_id) = owner_id else {
        return Ok(());
    };
    let status = get_quota_status(db, redis, default_quota_mb, owner_id).await?;
    check_quota(status.quota, status.usage.total, additional_bytes)
}

/// The same check inside the transaction that stores the bytes, serialised per owner and on
/// uncached usage. [`assert_within_quota`] runs before the body is read, so parallel uploads all
/// pass it; this one lets only those in that still fit.
pub async fn assert_within_quota_locked(
    tx: &mut PgConnection,
    default_quota_mb: u64,
    owner_id: Option<&str>,
    additional_bytes: i64,
) -> AppResult<()> {
    let Some(owner_id) = owner_id else {
        return Ok(());
    };
    let user = sqlx::query!(
        r#"SELECT role AS "role: Role", "storageQuota" AS storage_quota FROM "user" WHERE id = $1"#,
        owner_id
    )
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| AppError::not_found("User not found"))?;
    let Some(quota) = effective_quota(user.role, user.storage_quota, default_quota_mb) else {
        return Ok(());
    };
    sqlx::query!(
        r#"SELECT 1 AS "locked!" FROM pg_advisory_xact_lock($1, hashtext($2))"#,
        QUOTA_LOCK_CLASS,
        owner_id
    )
    .fetch_one(&mut *tx)
    .await?;
    let usage = compute_storage_usage(&mut *tx, owner_id).await?;
    check_quota(Some(quota), usage.total, additional_bytes)
}

fn check_quota(quota: Option<i64>, used: i64, additional_bytes: i64) -> AppResult<()> {
    let Some(quota) = quota else {
        return Ok(());
    };
    if used.saturating_add(additional_bytes) > quota {
        let free = (quota - used).max(0);
        return Err(AppError::bad_request(format!(
            "Storage quota exceeded: {} free of {}. Delete files or empty your recycle bin to free space.",
            format_mib(free),
            format_mib(quota)
        )));
    }
    Ok(())
}

/// `(bytes / MiB).toFixed(1) + " MB"`, with JavaScript's half-up rounding done exactly in
/// integers (a binary float would round 0.25 MiB to "0.2").
fn format_mib(bytes: i64) -> String {
    let bytes = i128::from(bytes.max(0));
    let mib = i128::from(MIB);
    let tenths = (bytes * 20 + mib) / (2 * mib);
    format!("{}.{} MB", tenths / 10, tenths % 10)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_quota_rules() {
        assert_eq!(effective_quota(Role::Superadmin, Some(10), 5), None);
        assert_eq!(effective_quota(Role::Viewer, Some(0), 5), None);
        assert_eq!(effective_quota(Role::Viewer, Some(1234), 5), Some(1234));
        assert_eq!(effective_quota(Role::Admin, None, 5), Some(5 * MIB));
        assert_eq!(effective_quota(Role::Guest, None, 0), None);
    }

    #[test]
    fn formats_like_to_fixed() {
        assert_eq!(format_mib(0), "0.0 MB");
        assert_eq!(format_mib(MIB / 4), "0.3 MB");
        assert_eq!(format_mib(MIB * 3 / 2), "1.5 MB");
        assert_eq!(format_mib(100 * MIB), "100.0 MB");
        assert_eq!(format_mib(MIB * 99 / 1000), "0.1 MB");
        assert_eq!(format_mib(-5), "0.0 MB");
    }
}
