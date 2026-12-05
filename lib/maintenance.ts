import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import {
  listObjects,
  removeObjects,
  listIncompleteUploads,
  abortMultipartUpload,
  KeyPrefix,
} from "@/lib/storage";
import { bustFileMeta } from "@/lib/file-meta";
import { invalidatePermCache } from "@/lib/permissions";
import { invalidateUserSearchCache } from "@/lib/search";
import { queueDriveDelete, queueDriveSync } from "@/lib/google-drive";
import { bustStorageUsage } from "@/lib/quota";

/** Soft-deleted files stay restorable from the recycle bin for this long. */
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Bulk-download archives are removed from storage after this long. */
const ARCHIVE_RETENTION_MS = 24 * 60 * 60 * 1000;
const PURGE_BATCH = 200;
const LOCK_KEY = "maintenance:lock";
const LOCK_TTL_SECONDS = 15 * 60;

/**
 * Permanently delete files: rows first (tags, notes, grants, versions… cascade
 * in Postgres), then the live binaries, thumbnails and every historical
 * version object. Deleting rows first means a storage failure can only leave
 * unreferenced objects, which `sweepOrphanObjects` collects later, never rows
 * pointing at missing content.
 */
async function hardDeleteFiles(fileIds: string[]): Promise<number> {
  if (fileIds.length === 0) return 0;
  const files = await db.file.findMany({
    where: { id: { in: fileIds } },
    select: {
      id: true,
      ownerId: true,
      objectKey: true,
      thumbnailKey: true,
      versions: { select: { objectKey: true } },
    },
  });
  if (files.length === 0) return 0;

  // Capture the Drive copies before the link rows cascade away.
  for (const f of files) await queueDriveDelete(f.id);

  const ids = files.map((f) => f.id);
  const { count } = await db.file.deleteMany({ where: { id: { in: ids } } });

  const keys = files.flatMap((f) => [
    f.objectKey,
    ...f.versions.map((v) => v.objectKey),
    ...(f.thumbnailKey ? [f.thumbnailKey] : []),
  ]);
  await removeObjects(keys).catch((err) =>
    console.error("[maintenance] Object removal failed; orphan sweep will retry:", err),
  );
  await Promise.all(ids.map((id) => Promise.all([bustFileMeta(id), invalidatePermCache(null, id)])));
  await bustStorageUsage(files.map((f) => f.ownerId));
  return count;
}

/** Permanently delete one file (see `hardDeleteFiles`). */
export async function hardDeleteFile(fileId: string): Promise<void> {
  await hardDeleteFiles([fileId]);
}

/** Expired files (TTL reached) move to the recycle bin. */
export async function expireFiles(now = new Date()): Promise<number> {
  const { count } = await db.file.updateMany({
    where: { expiresAt: { lte: now }, deletedAt: null },
    data: { deletedAt: now },
  });
  // Mirror the move to the recycle bin (trash the Drive copies).
  if (count > 0) await queueDriveSync({ file: { deletedAt: now } });
  return count;
}

/** Drop time-limited grants past their expiry, and long-dead share links. */
export async function cleanupShares(now = new Date()): Promise<number> {
  const grants = await db.filePermission.deleteMany({ where: { expiresAt: { lte: now } } });
  const groupGrants = await db.fileGroupPermission.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  const folderGrants = await db.folderPermission.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  const cutoff = new Date(now.getTime() - TRASH_RETENTION_MS);
  const links = await db.shareLink.deleteMany({
    where: {
      OR: [{ revokedAt: { lt: cutoff } }, { expiresAt: { lt: cutoff } }],
    },
  });
  return grants.count + groupGrants.count + folderGrants.count + links.count;
}

/** Hard-delete recycle-bin entries older than the retention window, in batches. */
export async function purgeTrash(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - TRASH_RETENTION_MS);
  let purged = 0;

  for (;;) {
    const batch = await db.file.findMany({
      where: { deletedAt: { lt: cutoff } },
      select: { id: true },
      take: PURGE_BATCH,
    });
    if (batch.length === 0) break;
    try {
      purged += await hardDeleteFiles(batch.map((f) => f.id));
    } catch (err) {
      console.error("[maintenance] Failed to purge a trash batch:", err);
      break; // Retry on the next pass instead of spinning on the same rows.
    }
    if (batch.length < PURGE_BATCH) break;
  }
  return purged;
}

/** Remove bulk-download ZIPs older than the retention window. */
export async function cleanupArchives(now = new Date()): Promise<number> {
  const cutoff = now.getTime() - ARCHIVE_RETENTION_MS;
  const stale: string[] = [];
  for await (const obj of listObjects(`${KeyPrefix.archive}/`)) {
    if (obj.lastModified.getTime() < cutoff) stale.push(obj.name);
  }
  for (let i = 0; i < stale.length; i += 500) {
    await removeObjects(stale.slice(i, i + 500));
  }
  return stale.length;
}

/**
 * Prefixes whose objects must be referenced by a row. Archives are excluded
 * (they are cleaned by age in `cleanupArchives`).
 */
const SWEPT_PREFIXES = [KeyPrefix.file, KeyPrefix.derived, KeyPrefix.thumbnail, KeyPrefix.avatar];
/** Objects younger than this may belong to an upload still in flight. */
const ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
const ORPHAN_SWEEP_KEY = "maintenance:orphan-sweep";
const ORPHAN_SWEEP_INTERVAL_SECONDS = 24 * 60 * 60;
const SWEEP_BATCH = 500;

/** Of `keys`, those no File, FileVersion, thumbnail or avatar row points at. */
async function unreferencedKeys(keys: string[]): Promise<string[]> {
  const [files, thumbs, versions, avatars] = await Promise.all([
    db.file.findMany({ where: { objectKey: { in: keys } }, select: { objectKey: true } }),
    db.file.findMany({ where: { thumbnailKey: { in: keys } }, select: { thumbnailKey: true } }),
    db.fileVersion.findMany({ where: { objectKey: { in: keys } }, select: { objectKey: true } }),
    db.user.findMany({ where: { avatarKey: { in: keys } }, select: { avatarKey: true } }),
  ]);
  const used = new Set<string | null>([
    ...files.map((r) => r.objectKey),
    ...thumbs.map((r) => r.thumbnailKey),
    ...versions.map((r) => r.objectKey),
    ...avatars.map((r) => r.avatarKey),
  ]);
  return keys.filter((k) => !used.has(k));
}

/**
 * Remove storage objects no database row references: leftovers from crashed
 * uploads, failed compensations, or object deletes that failed after their
 * row was removed, plus stale unfinished multipart uploads. Runs at most once a day; objects inside the grace window
 * are never touched.
 */
export async function sweepOrphanObjects(now = new Date()): Promise<number> {
  const due = await redis.set(ORPHAN_SWEEP_KEY, now.toISOString(), "EX", ORPHAN_SWEEP_INTERVAL_SECONDS, "NX");
  if (!due) return 0;

  const cutoff = now.getTime() - ORPHAN_GRACE_MS;
  let removed = 0;
  let batch: string[] = [];
  const flush = async () => {
    const orphans = await unreferencedKeys(batch);
    batch = [];
    if (orphans.length > 0) {
      await removeObjects(orphans);
      removed += orphans.length;
    }
  };

  for (const prefix of SWEPT_PREFIXES) {
    for await (const obj of listObjects(`${prefix}/`)) {
      if (obj.lastModified.getTime() >= cutoff) continue;
      batch.push(obj.name);
      if (batch.length >= SWEEP_BATCH) await flush();
    }
  }
  if (batch.length > 0) await flush();

  // Unfinished multipart uploads (interrupted uploads whose server process
  // died before it could abort them) hold storage but are not listed objects.
  for (const prefix of SWEPT_PREFIXES) {
    for await (const up of listIncompleteUploads(`${prefix}/`)) {
      if (!up.initiated || up.initiated.getTime() >= cutoff) continue;
      await abortMultipartUpload(up.key, up.uploadId).catch(() => {});
      removed++;
    }
  }
  return removed;
}

export interface MaintenanceReport {
  ran: boolean;
  expired: number;
  purged: number;
  archivesRemoved: number;
  sharesRemoved: number;
  orphansRemoved: number;
}

/**
 * Run every maintenance task once. Guarded by a Redis lock so concurrent
 * callers (several workers, or the cron route) never overlap.
 */
export async function runMaintenance(): Promise<MaintenanceReport> {
  const token = randomUUID();
  const acquired = await redis.set(LOCK_KEY, token, "EX", LOCK_TTL_SECONDS, "NX");
  if (!acquired) {
    return { ran: false, expired: 0, purged: 0, archivesRemoved: 0, sharesRemoved: 0, orphansRemoved: 0 };
  }

  try {
    const now = new Date();
    const expired = await expireFiles(now);
    const purged = await purgeTrash(now);
    const archivesRemoved = await cleanupArchives(now).catch((err) => {
      console.error("[maintenance] Archive cleanup failed:", err);
      return 0;
    });
    const sharesRemoved = await cleanupShares(now);
    const orphansRemoved = await sweepOrphanObjects(now).catch((err) => {
      console.error("[maintenance] Orphan sweep failed:", err);
      return 0;
    });
    if (expired > 0 || purged > 0 || sharesRemoved > 0) await invalidateUserSearchCache();
    return { ran: true, expired, purged, archivesRemoved, sharesRemoved, orphansRemoved };
  } finally {
    // Release only our own lock.
    if ((await redis.get(LOCK_KEY)) === token) await redis.del(LOCK_KEY);
  }
}
