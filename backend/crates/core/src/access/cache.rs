//! Grant loading and the cached access decision (R3.3; port of `getCachedAccess`,
//! `requireAccess`, `requireContributor` and `invalidatePermCache` in `lib/permissions.ts`).
//!
//! Decisions are cached per (caller, file) under a key that embeds the current global,
//! per-file and per-user invalidation epochs, so invalidating is one `SET` of a fresh epoch
//! instead of a keyspace scan. Epochs outlive every decision keyed under them
//! ([`EPOCH_TTL_SECONDS`] > [`PERM_TTL_SECONDS`]) and are never reused, so an expired epoch
//! cannot resurrect a stale decision. The cached value is the role name or `NONE`.

use ::redis::AsyncCommands;
use sqlx::PgPool;

use crate::access::folders::{folder_grant_for_path, is_isolated_path, now_utc};
use crate::access::resolve::{AccessContext, AccessFile, AccessUser, GrantSet, max_level, resolve_access};
use crate::error::{AppError, AppResult};
use crate::ids::new_cuid;
use crate::model::{Role, Timestamp, Visibility};
use crate::redis::{Namespace, RedisHandle, key};

/// Lifetime of a cached decision, in seconds.
pub const PERM_TTL_SECONDS: u64 = 5 * 60;
/// Lifetime of an invalidation epoch, in seconds (longer than any decision).
pub const EPOCH_TTL_SECONDS: u64 = 60 * 60;
/// Cached value for "no access".
const NONE: &str = "NONE";

/// Role name as stored in the cache (the Prisma enum spelling).
pub(crate) const fn role_name(role: Role) -> &'static str {
    match role {
        Role::Superadmin => "SUPERADMIN",
        Role::Admin => "ADMIN",
        Role::Editor => "EDITOR",
        Role::Viewer => "VIEWER",
        Role::Guest => "GUEST",
    }
}

/// Inverse of [`role_name`].
fn parse_role(name: &str) -> Option<Role> {
    [
        Role::Superadmin,
        Role::Admin,
        Role::Editor,
        Role::Viewer,
        Role::Guest,
    ]
    .into_iter()
    .find(|role| role_name(*role) == name)
}

/// `perm:epoch`.
fn global_epoch_key() -> String {
    key(Namespace::Perm, &[&"epoch"])
}

/// `perm:epoch:u:<userId>`.
fn user_epoch_key(user_id: &str) -> String {
    key(Namespace::Perm, &[&"epoch", &"u", &user_id])
}

/// `perm:epoch:f:<fileId>`.
fn file_epoch_key(file_id: &str) -> String {
    key(Namespace::Perm, &[&"epoch", &"f", &file_id])
}

/// `perm:<userId|guest>:<fileId>:<global epoch>:<file epoch>[:<user epoch>]`, a missing
/// epoch reading as `0`.
async fn decision_key(redis: &RedisHandle, user_id: Option<&str>, file_id: &str) -> AppResult<String> {
    let mut keys = vec![global_epoch_key(), file_epoch_key(file_id)];
    if let Some(user_id) = user_id {
        keys.push(user_epoch_key(user_id));
    }
    let epochs: Vec<Option<String>> = redis.conn().mget(&keys).await.map_err(AppError::internal)?;
    let mut parts = vec![user_id.unwrap_or("guest").to_owned(), file_id.to_owned()];
    parts.extend(
        epochs
            .into_iter()
            .map(|epoch| epoch.unwrap_or_else(|| "0".to_owned())),
    );
    let parts: Vec<&dyn std::fmt::Display> =
        parts.iter().map(|part| part as &dyn std::fmt::Display).collect();
    Ok(key(Namespace::Perm, &parts))
}

/// Seconds until `expires_at`, rounded up, at least 1.
fn seconds_until(expires_at: Timestamp, now: Timestamp) -> u64 {
    let ms = (expires_at - now).num_milliseconds();
    u64::try_from((ms + 999).div_euclid(1000)).unwrap_or(0).max(1)
}

/// The file columns the resolver reads.
struct FileFacts {
    owner_id: Option<String>,
    folder_path: String,
    visibility: Visibility,
    is_mention_restricted: bool,
}

/// One unexpired explicit grant on the file, tagged with its source.
struct GrantRow {
    source: String,
    role: Role,
    expires_at: Option<Timestamp>,
}

/// Resolve access without the cache: the decision plus how long it may be cached (capped by
/// the earliest expiry of the grants it used). `404` when the file does not exist;
/// soft-delete and expiry are not checked (recovery flows operate on deleted rows).
pub(crate) async fn resolve_uncached(
    db: &PgPool,
    user: Option<AccessUser<'_>>,
    file_id: &str,
    now: Timestamp,
) -> AppResult<(Option<Role>, u64)> {
    let file = sqlx::query_as!(
        FileFacts,
        r#"SELECT "ownerId" AS owner_id, "folderPath" AS folder_path,
            visibility AS "visibility: Visibility", "isMentionRestricted" AS is_mention_restricted
        FROM file WHERE id = $1"#,
        file_id
    )
    .fetch_optional(db)
    .await?
    .ok_or_else(|| AppError::not_found("File not found"))?;

    let mut grants = GrantSet::default();
    let mut mentioned = false;
    let mut ttl = PERM_TTL_SECONDS;
    /* Isolated folders override every other rule, the file owner's included. */
    let isolated_out = match user {
        Some(user) if user.role != Role::Superadmin && file.owner_id.as_deref() != Some(user.id) => {
            let rows = sqlx::query_as!(
                GrantRow,
                r#"SELECT 'direct' AS "source!", role AS "role!: Role", "expiresAt" AS "expires_at?"
                FROM file_permission
                WHERE "fileId" = $1 AND "userId" = $2 AND ("expiresAt" IS NULL OR "expiresAt" > $3)
                UNION ALL
                SELECT 'group', fgp.role, fgp."expiresAt"
                FROM file_group_permission fgp
                WHERE fgp."fileId" = $1 AND (fgp."expiresAt" IS NULL OR fgp."expiresAt" > $3)
                    AND EXISTS (SELECT 1 FROM group_member gm WHERE gm."groupId" = fgp."groupId" AND gm."userId" = $2)"#,
                file_id,
                user.id,
                now
            )
            .fetch_all(db)
            .await?;
            for row in rows {
                if row.source == "direct" {
                    grants.direct = max_level(grants.direct, Some(row.role));
                } else {
                    grants.group = max_level(grants.group, Some(row.role));
                }
                /* Never cache a time-limited grant past its expiry. */
                if let Some(expires_at) = row.expires_at {
                    ttl = ttl.min(seconds_until(expires_at, now));
                }
            }

            let folder = folder_grant_for_path(db, user, &file.folder_path, now).await?;
            grants.folder = folder.level;
            if let (Some(_), Some(expires_at)) = (folder.level, folder.earliest_expiry) {
                ttl = ttl.min(seconds_until(expires_at, now));
            }

            if file.is_mention_restricted {
                mentioned = sqlx::query_scalar!(
                    r#"SELECT EXISTS (
                        SELECT 1 FROM file_mention WHERE "fileId" = $1 AND "mentionedUserId" = $2
                    ) AS "mentioned!""#,
                    file_id,
                    user.id
                )
                .fetch_one(db)
                .await?;
            }
            folder.blocked
        }
        /* The owner path skipped the grant lookup; isolation still applies. */
        Some(user) if user.role != Role::Superadmin => {
            let folder = folder_grant_for_path(db, user, &file.folder_path, now).await?;
            if let Some(expires_at) = folder.earliest_expiry {
                ttl = ttl.min(seconds_until(expires_at, now));
            }
            folder.blocked
        }
        Some(_) => false,
        None => is_isolated_path(db, &file.folder_path).await?,
    };

    let level = if isolated_out {
        None
    } else {
        resolve_access(&AccessContext {
            user,
            file: AccessFile {
                owner_id: file.owner_id.as_deref(),
                visibility: file.visibility,
                mention_restricted: file.is_mention_restricted,
            },
            grants,
            mentioned,
        })
    };
    Ok((level, ttl))
}

/// The caller's access level on a file, cached (`getCachedAccess`). `None` is no access;
/// `404` when the file does not exist. Soft-delete and expiry are the caller's filter.
pub async fn access_for(
    db: &PgPool,
    redis: &RedisHandle,
    user: Option<AccessUser<'_>>,
    file_id: &str,
) -> AppResult<Option<Role>> {
    let cache_key = decision_key(redis, user.map(|user| user.id), file_id).await?;
    let cached: Option<String> = redis.conn().get(&cache_key).await.map_err(AppError::internal)?;
    match cached.as_deref() {
        Some(NONE) => return Ok(None),
        Some(name) => {
            if let Some(role) = parse_role(name) {
                return Ok(Some(role));
            }
        }
        None => {}
    }

    let (level, ttl) = resolve_uncached(db, user, file_id, now_utc()).await?;
    let value = level.map_or(NONE, role_name);
    let _: () = redis
        .conn()
        .set_ex(&cache_key, value, ttl)
        .await
        .map_err(AppError::internal)?;
    Ok(level)
}

/// [`access_for`] that fails with `403` below `min` (`requireAccess`).
pub async fn require(
    db: &PgPool,
    redis: &RedisHandle,
    user: Option<AccessUser<'_>>,
    file_id: &str,
    min: Role,
) -> AppResult<Role> {
    match access_for(db, redis, user, file_id).await? {
        Some(level) if level.at_least(min) => Ok(level),
        _ => Err(AppError::forbidden("You do not have access to this resource")),
    }
}

/// Whether a user may contribute collaborative content (notes, tags) to a file
/// (`requireContributor`): EDITOR or above, or a mentioned user. Plain visibility-derived
/// VIEWER access is not enough.
pub async fn require_contributor(
    db: &PgPool,
    redis: &RedisHandle,
    user: AccessUser<'_>,
    file_id: &str,
) -> AppResult<Role> {
    let level = access_for(db, redis, Some(user), file_id)
        .await?
        .ok_or_else(|| AppError::forbidden("You do not have access to this resource"))?;
    if level.at_least(Role::Editor) {
        return Ok(level);
    }
    let mentioned = sqlx::query_scalar!(
        r#"SELECT EXISTS (
            SELECT 1 FROM file_mention WHERE "fileId" = $1 AND "mentionedUserId" = $2
        ) AS "mentioned!""#,
        file_id,
        user.id
    )
    .fetch_one(db)
    .await?;
    if !mentioned {
        return Err(AppError::forbidden(
            "Only collaborators can contribute to this file",
        ));
    }
    Ok(level)
}

/// Invalidate cached decisions for a file, a user, or (both `None`) everything
/// (`invalidatePermCache`). Call it after every grant, group, folder-share, ownership or
/// visibility change, exactly where the TS code does.
///
/// ponytail: user + file bumps the whole file's epoch; a per-pair epoch is not worth a
/// fourth key.
pub async fn invalidate(redis: &RedisHandle, user_id: Option<&str>, file_id: Option<&str>) -> AppResult<()> {
    let epoch_key = match (file_id, user_id) {
        (Some(file_id), _) => file_epoch_key(file_id),
        (None, Some(user_id)) => user_epoch_key(user_id),
        (None, None) => global_epoch_key(),
    };
    redis
        .conn()
        .set_ex::<_, _, ()>(&epoch_key, new_cuid(), EPOCH_TTL_SECONDS)
        .await
        .map_err(AppError::internal)
}

#[cfg(test)]
mod tests {
    use chrono::Duration;

    use super::*;
    use crate::access::testing::{Seed, redis};

    #[test]
    fn role_names_round_trip() {
        for role in [
            Role::Superadmin,
            Role::Admin,
            Role::Editor,
            Role::Viewer,
            Role::Guest,
        ] {
            assert_eq!(parse_role(role_name(role)), Some(role));
        }
        assert_eq!(parse_role(NONE), None);
        assert_eq!(global_epoch_key(), "perm:epoch");
        assert_eq!(user_epoch_key("u1"), "perm:epoch:u:u1");
        assert_eq!(file_epoch_key("f1"), "perm:epoch:f:f1");
    }

    #[test]
    fn ttl_rounds_up_and_never_reaches_zero() {
        let now = now_utc();
        assert_eq!(seconds_until(now + Duration::milliseconds(1500), now), 2);
        assert_eq!(seconds_until(now + Duration::seconds(30), now), 30);
        assert_eq!(seconds_until(now, now), 1);
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn a_cache_hit_runs_no_sql(db: PgPool) {
        let redis = redis();
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let reader = seed.user(Role::Viewer).await;
        let file = seed.file(Some(&owner), "/", Visibility::Private).await;
        seed.file_grant(&file, &reader, Role::Editor, None).await;

        let caller = Some(AccessUser {
            id: &reader,
            role: Role::Viewer,
        });
        assert_eq!(
            access_for(&db, &redis, caller, &file).await.unwrap(),
            Some(Role::Editor)
        );
        /* A closed pool fails every query, so a hit proves zero SQL. */
        db.close().await;
        assert_eq!(
            access_for(&db, &redis, caller, &file).await.unwrap(),
            Some(Role::Editor)
        );
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn invalidation_makes_a_grant_change_visible(db: PgPool) {
        let redis = redis();
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let reader = seed.user(Role::Viewer).await;
        let file = seed.file(Some(&owner), "/", Visibility::Private).await;
        let caller = Some(AccessUser {
            id: &reader,
            role: Role::Viewer,
        });

        assert_eq!(access_for(&db, &redis, caller, &file).await.unwrap(), None);
        seed.file_grant(&file, &reader, Role::Viewer, None).await;
        assert_eq!(
            access_for(&db, &redis, caller, &file).await.unwrap(),
            None,
            "still cached"
        );
        invalidate(&redis, None, Some(&file)).await.unwrap();
        assert_eq!(
            access_for(&db, &redis, caller, &file).await.unwrap(),
            Some(Role::Viewer)
        );

        sqlx::query(r#"UPDATE file_permission SET role = 'EDITOR' WHERE "fileId" = $1"#)
            .bind(&file)
            .execute(&db)
            .await
            .unwrap();
        invalidate(&redis, Some(&reader), None).await.unwrap();
        assert_eq!(
            access_for(&db, &redis, caller, &file).await.unwrap(),
            Some(Role::Editor)
        );
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn require_gates(db: PgPool) {
        let redis = redis();
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let reader = seed.user(Role::Viewer).await;
        let mentioned = seed.user(Role::Viewer).await;
        let file = seed.file(Some(&owner), "/", Visibility::Public).await;
        seed.mention(&file, &mentioned).await;
        let reader_user = AccessUser {
            id: &reader,
            role: Role::Viewer,
        };

        assert_eq!(
            require(&db, &redis, Some(reader_user), &file, Role::Viewer)
                .await
                .unwrap(),
            Role::Viewer
        );
        let err = require(&db, &redis, Some(reader_user), &file, Role::Editor)
            .await
            .unwrap_err();
        assert_eq!(err.status(), 403);
        assert_eq!(err.message(), "You do not have access to this resource");

        let err = require_contributor(&db, &redis, reader_user, &file)
            .await
            .unwrap_err();
        assert_eq!(err.message(), "Only collaborators can contribute to this file");
        let mentioned_user = AccessUser {
            id: &mentioned,
            role: Role::Viewer,
        };
        assert_eq!(
            require_contributor(&db, &redis, mentioned_user, &file)
                .await
                .unwrap(),
            Role::Viewer
        );
        let owner_user = AccessUser {
            id: &owner,
            role: Role::Viewer,
        };
        assert_eq!(
            require_contributor(&db, &redis, owner_user, &file).await.unwrap(),
            Role::Admin
        );

        let missing = access_for(&db, &redis, None, "no-such-file").await.unwrap_err();
        assert_eq!(missing.status(), 404);
    }

    #[sqlx::test(migrations = "../../migrations")]
    async fn expiring_grants_cap_the_ttl(db: PgPool) {
        let seed = Seed::new(&db);
        let owner = seed.user(Role::Viewer).await;
        let reader = seed.user(Role::Viewer).await;
        let file = seed.file(Some(&owner), "/", Visibility::Private).await;
        let now = now_utc();
        seed.file_grant(&file, &reader, Role::Viewer, Some(now + Duration::seconds(42)))
            .await;
        let caller = Some(AccessUser {
            id: &reader,
            role: Role::Viewer,
        });
        let (level, ttl) = resolve_uncached(&db, caller, &file, now).await.unwrap();
        assert_eq!(level, Some(Role::Viewer));
        assert_eq!(ttl, 42);
        let (expired, _) = resolve_uncached(&db, caller, &file, now + Duration::seconds(43))
            .await
            .unwrap();
        assert_eq!(expired, None);
    }
}
