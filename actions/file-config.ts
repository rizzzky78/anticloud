"use server";

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { assertWriteAccess, assertNotReadOnly } from "@/lib/file-access";
import { bustFileMeta } from "@/lib/file-meta";
import { cookies } from "next/headers";
import type { Role } from "@prisma/client";
import { getCachedAccess, invalidatePermCache } from "@/lib/permissions";
import { checkRateLimit, isThrottled, recordFailure } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/client-ip";
import {
  FILE_PASSWORD_MAX,
  FILE_UNLOCK_MAX_AGE,
  filePasswordSchema,
  fileUnlockCookieName,
  fileUnlockCookieValue,
  hashFilePassword,
  verifyFilePassword,
} from "@/lib/file-password";
import { getRequestOrigin } from "@/lib/request-origin";
import { recordAudit } from "@/lib/audit";
import { TRASH_RETENTION_MS, hardDeleteFile } from "@/lib/maintenance";
import { invalidateUserSearchCache } from "@/lib/search";
import { queueDriveSyncFiles } from "@/lib/google-drive";

// Recovery window for soft-deleted files (the maintenance pass hard-deletes after this).
const GRACE_WINDOW_MS = TRASH_RETENTION_MS;

type SessionUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>["user"];

// ─── 5.1 — TTL & soft-delete ──────────────────────────────────────────────────

const setTTLSchema = z.object({
  fileId: z.string().min(1),
  // ISO-8601 datetime string, or null to clear the TTL.
  expiresAt: z.iso.datetime().nullable(),
});

/**
 * Set or clear the TTL on a file.
 * When `expiresAt` is reached the file becomes inaccessible; phase-09's expiry
 * cron will soft-delete it and later hard-delete it after the grace window.
 * This config op is not blocked by isReadOnly.
 */
export const setTTL = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, expiresAt } = setTTLSchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);

  await db.file.update({
    where: { id: fileId },
    data: { expiresAt: expiresAt ? new Date(expiresAt) : null },
  });

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  await recordAudit({
    action: "file.set_ttl",
    targetType: "file",
    targetId: fileId,
    metadata: { expiresAt },
  });
  return { fileId };
});

const fileIdSchema = z.object({ fileId: z.string().min(1) });

/**
 * Soft-delete a file: sets `deletedAt` to now. The file disappears from all
 * normal listings and serves until a SUPERADMIN recovers it or the phase-09
 * cron hard-deletes it after the grace window.
 * Blocked by isReadOnly unless caller is SUPERADMIN.
 */
export const softDeleteFile = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = fileIdSchema.parse(payload);
  const file = await assertWriteAccess(session.user as SessionUser, fileId);
  assertNotReadOnly(file, session.user.role as string | undefined);

  await db.file.update({
    where: { id: fileId },
    data: { deletedAt: new Date() },
  });

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  await queueDriveSyncFiles(fileId);
  // Evict all permission decisions — the file is now inaccessible.
  await invalidatePermCache(null, fileId);
  await recordAudit({
    action: "file.soft_delete",
    targetType: "file",
    targetId: fileId,
  });
  return { fileId };
});

const bulkFileIdsSchema = z.object({
  fileIds: z.array(z.string().min(1)).min(1).max(200),
});

/**
 * Soft-delete several files in one call. Each file is checked independently for
 * write access and the read-only flag, so a single unauthorized or read-only
 * file does not abort the whole batch. Returns the ids that succeeded and the
 * ones that failed (with a reason) so the UI can report partial results.
 * Blocked by isReadOnly per-file unless caller is SUPERADMIN.
 */
export const bulkSoftDeleteFiles = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileIds } = bulkFileIdsSchema.parse(payload);
  // De-duplicate while preserving caller intent.
  const uniqueIds = Array.from(new Set(fileIds));

  const deleted: string[] = [];
  const failed: { fileId: string; reason: string }[] = [];

  for (const fileId of uniqueIds) {
    try {
      const file = await assertWriteAccess(session.user as SessionUser, fileId);
      assertNotReadOnly(file, session.user.role as string | undefined);

      await db.file.update({
        where: { id: fileId },
        data: { deletedAt: new Date() },
      });

      await bustFileMeta(fileId);
      await invalidatePermCache(null, fileId);
      await queueDriveSyncFiles(fileId);
      await recordAudit({
        action: "file.soft_delete",
        targetType: "file",
        targetId: fileId,
      });
      deleted.push(fileId);
    } catch (err) {
      failed.push({
        fileId,
        reason: err instanceof AppError ? err.message : "Failed to delete file",
      });
    }
  }

  if (deleted.length > 0) await invalidateUserSearchCache();
  return { deleted, failed };
});

/**
 * Recover a soft-deleted file. SUPERADMIN only, within the 30-day grace window.
 */
export const recoverFile = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();
  if ((session.user.role as string) !== "SUPERADMIN") throw AppError.forbidden();

  const { fileId } = fileIdSchema.parse(payload);

  // Load the file even when soft-deleted.
  const file = await db.file.findFirst({ where: { id: fileId } });
  if (!file) throw AppError.notFound("File not found");

  if (!file.deletedAt) {
    // Already active — idempotent success.
    return { fileId };
  }

  const elapsed = Date.now() - file.deletedAt.getTime();
  if (elapsed > GRACE_WINDOW_MS) {
    throw AppError.badRequest(
      "Recovery window has expired (30-day grace period). File must be restored from backup.",
    );
  }

  // An expired file restored from the bin would be re-trashed by the next
  // maintenance pass; restoring clears a TTL that is already in the past.
  const ttlElapsed = file.expiresAt !== null && file.expiresAt.getTime() <= Date.now();
  await db.file.update({
    where: { id: fileId },
    data: { deletedAt: null, ...(ttlElapsed ? { expiresAt: null } : {}) },
  });

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  await queueDriveSyncFiles(fileId);
  await recordAudit({
    action: "file.recover",
    targetType: "file",
    targetId: fileId,
  });
  return { fileId };
});

/**
 * Restore a soft-deleted file the caller owns (or holds an ADMIN/SUPERADMIN
 * grant on), within the 30-day grace window. This is the user-facing recycle
 * bin counterpart to `recoverFile` (which is SUPERADMIN-only and unscoped).
 */
export const restoreFile = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = fileIdSchema.parse(payload);
  // Write access is required; allow operating on the soft-deleted row.
  const file = await assertWriteAccess(session.user as SessionUser, fileId, {
    allowSoftDeleted: true,
  });

  if (!file.deletedAt) {
    // Already active — idempotent success.
    return { fileId };
  }

  const elapsed = Date.now() - file.deletedAt.getTime();
  if (elapsed > GRACE_WINDOW_MS) {
    throw AppError.badRequest(
      "Recovery window has expired (30-day grace period). File must be restored from backup.",
    );
  }

  // An expired file restored from the bin would be re-trashed by the next
  // maintenance pass; restoring clears a TTL that is already in the past.
  const ttlElapsed = file.expiresAt !== null && file.expiresAt.getTime() <= Date.now();
  await db.file.update({
    where: { id: fileId },
    data: { deletedAt: null, ...(ttlElapsed ? { expiresAt: null } : {}) },
  });

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  // Re-evaluate access now that the file is live again.
  await invalidatePermCache(null, fileId);
  await queueDriveSyncFiles(fileId);
  await recordAudit({
    action: "file.restore",
    targetType: "file",
    targetId: fileId,
  });
  return { fileId };
});

// ─── 5.2 — Permanent presigned URL token ─────────────────────────────────────

/**
 * Generate (or rotate) a permanent URL token for a file.
 * The token is stored on the file row; the URL is `<request origin>/api/files/p/<token>`.
 * The URL only serves content while the file is PUBLIC — changing visibility to
 * PRIVATE makes the URL return 404 even though the token is unchanged.
 */
export const generatePermanentToken = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = fileIdSchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);

  // 192-bit CSPRNG token, URL-safe.
  const token = randomBytes(24).toString("base64url");

  await db.file.update({
    where: { id: fileId },
    data: { permanentUrlToken: token },
  });

  await bustFileMeta(fileId);
  await recordAudit({
    action: "file.generate_token",
    targetType: "file",
    targetId: fileId,
  });

  const url = `${await getRequestOrigin()}/api/files/p/${token}`;
  return { fileId, token, url };
});

/**
 * Revoke a file's permanent URL token. Any existing permanent URL immediately
 * stops serving, even before the token value is regenerated.
 */
export const revokePermanentToken = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = fileIdSchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);

  await db.file.update({
    where: { id: fileId },
    data: { permanentUrlToken: null },
  });

  await bustFileMeta(fileId);
  await recordAudit({
    action: "file.revoke_token",
    targetType: "file",
    targetId: fileId,
  });
  return { fileId };
});

// ─── 5.3 — Read-only mode ─────────────────────────────────────────────────────

const setReadOnlySchema = z.object({
  fileId: z.string().min(1),
  isReadOnly: z.boolean(),
});

/**
 * Set or lift the read-only flag.
 * Setting it prevents all content mutations (replace, delete, rename, move) for
 * non-superadmin callers. SUPERADMIN can always override.
 * setReadOnly itself is not blocked by the current flag — an owner can always
 * toggle it (including lifting it).
 */
export const setReadOnly = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, isReadOnly } = setReadOnlySchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);

  await db.file.update({
    where: { id: fileId },
    data: { isReadOnly },
  });

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  await recordAudit({
    action: "file.set_readonly",
    targetType: "file",
    targetId: fileId,
    metadata: { isReadOnly },
  });
  return { fileId };
});

// ─── 5.4 — Mention-restricted access ─────────────────────────────────────────

const setMentionRestrictedSchema = z.object({
  fileId: z.string().min(1),
  isMentionRestricted: z.boolean(),
});

/**
 * Enable or disable mention-restricted access.
 * When enabled, users who would otherwise reach a file via public visibility
 * are denied unless they appear in the file's mention list (phase-06).
 * Users with explicit file-permission grants are unaffected (restriction is
 * additive, applied only after RBAC in the resolution order).
 * Changing this setting invalidates the permission cache for the file.
 */
export const setMentionRestricted = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, isMentionRestricted } = setMentionRestrictedSchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);

  await db.file.update({
    where: { id: fileId },
    data: { isMentionRestricted },
  });

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  // Mention-restriction change affects all permission decisions for this file.
  await invalidatePermCache(null, fileId);
  await recordAudit({
    action: "file.set_mention_restricted",
    targetType: "file",
    targetId: fileId,
    metadata: { isMentionRestricted },
  });
  return { fileId };
});

// ─── Permanent deletion from the recycle bin ─────────────────────────────────

/**
 * Permanently delete a file that is already in the recycle bin: removes the
 * binary (and every derived storage object) and the database row. Requires
 * manage access; read-only files can only be purged by a SUPERADMIN.
 */
export const deleteFilePermanently = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = fileIdSchema.parse(payload);
  const file = await assertWriteAccess(session.user as SessionUser, fileId, {
    allowSoftDeleted: true,
  });
  if (!file.deletedAt) {
    throw AppError.badRequest("Move the file to the recycle bin first");
  }
  assertNotReadOnly(file, session.user.role as string | undefined);

  await hardDeleteFile(fileId);
  await invalidateUserSearchCache();
  await recordAudit({
    action: "file.hard_delete",
    targetType: "file",
    targetId: fileId,
    metadata: { displayName: file.displayName },
  });
  return { fileId };
});

// ─── Access password ─────────────────────────────────────────────────────────

const setPasswordSchema = z.object({
  fileId: z.string().min(1),
  // null clears the password.
  password: filePasswordSchema.nullable(),
});

/**
 * Set, change, or clear a file's access password (managers only). Changing
 * the hash invalidates every outstanding unlock cookie. Not blocked by
 * isReadOnly (it is access config, not content).
 */
export const setFilePassword = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, password } = setPasswordSchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);

  await db.file.update({
    where: { id: fileId },
    data: { accessPasswordHash: password ? await hashFilePassword(password) : null },
  });
  // A public Google Drive copy would bypass the new password: make it private.
  if (password) {
    const { count } = await db.driveLink.updateMany({
      where: { fileId, sharing: "PUBLIC" },
      data: { sharing: "PRIVATE", status: "PENDING" },
    });
    if (count > 0) await queueDriveSyncFiles(fileId);
  }

  await bustFileMeta(fileId);
  // Listings, folder paths and search results key on this epoch.
  await invalidateUserSearchCache();
  await recordAudit({
    actorId: session.user.id,
    action: password ? "file.password_set" : "file.password_clear",
    targetType: "file",
    targetId: fileId,
  });
  return { fileId, hasPassword: !!password };
});

/**
 * Unlock a password-protected file for this browser. Works without a session
 * (anonymous visitors of PUBLIC files); the caller must already be able to
 * read the file. Rate-limited per file and client IP against guessing.
 */
export const unlockFile = safeAction(async (payload: unknown): Promise<{ ok: boolean; message?: string }> => {
  // The password bound counts UTF-16 units: a code point takes up to two.
  const { fileId, password } = z
    .object({ fileId: z.string().min(1).max(64), password: z.string().min(1).max(FILE_PASSWORD_MAX * 2) })
    .parse(payload);

  // Per client and, since the password can be as short as 4 characters, per file across
  // all clients: wrong guesses from rotating addresses still run out.
  const ip = await getClientIp();
  const limit = await checkRateLimit(`file-unlock:${fileId}:${ip}`, 10, 300);
  if (!limit.allowed || (await isThrottled(`file-unlock-fail:${fileId}`, 30, 15 * 60))) {
    return { ok: false, message: "Too many attempts. Try again in a few minutes." };
  }

  const session = await getCurrentUser().catch(() => null);
  const user = session ? { id: session.user.id, role: session.user.role as Role } : null;

  const file = await db.file.findFirst({
    where: {
      id: fileId,
      deletedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    select: { id: true, accessPasswordHash: true },
  });
  const level = file ? await getCachedAccess(user, fileId).catch(() => null) : null;
  if (!file || !level || !file.accessPasswordHash) {
    return { ok: false, message: "This file is not available." };
  }

  if (!(await verifyFilePassword(password, file.accessPasswordHash))) {
    await recordFailure(`file-unlock-fail:${fileId}`, 15 * 60);
    await recordAudit({
      actorId: user?.id ?? null,
      action: "file.unlock_failed",
      targetType: "file",
      targetId: fileId,
    });
    return { ok: false, message: "Incorrect password." };
  }

  (await cookies()).set(fileUnlockCookieName(file.id), fileUnlockCookieValue(file), {
    httpOnly: true,
    sameSite: "lax",
    secure: (await getRequestOrigin()).startsWith("https://"),
    path: "/",
    maxAge: FILE_UNLOCK_MAX_AGE,
  });
  return { ok: true };
});
