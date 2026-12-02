"use server";

import { z } from "zod";
import { headers } from "next/headers";
import type { Role } from "@prisma/client";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { googleDriveEnabled } from "@/lib/env";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { requireAccess } from "@/lib/permissions";
import { recordAudit } from "@/lib/audit";
import { enqueueJob } from "@/lib/jobs";
import { hasDriveScope } from "@/lib/google-drive-scope";
import {
  deleteDriveFile,
  getDriveConnection,
  queueDriveSyncFiles,
  revokeGoogleGrant,
} from "@/lib/google-drive";

/**
 * Google Drive integration (plan/phase-24). Consent = linking a Google account
 * (Settings). Only the file's owner can mirror it to their own Drive; the
 * copy is then managed by the linking user.
 */

const sharingSchema = z.enum(["PRIVATE", "PUBLIC"]);
const fileIdSchema = z.object({ fileId: z.string().min(1) });

async function requireSession() {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();
  return session;
}

function requireEnabled() {
  if (!googleDriveEnabled) {
    throw AppError.badRequest("Google Drive integration is not configured on this server");
  }
}

async function requireConnected(userId: string) {
  const account = await getDriveConnection(userId);
  if (!account || !hasDriveScope(account.scope)) {
    throw AppError.badRequest("Connect Google Drive in Settings first");
  }
}

/** The caller's own link on a file (they hold the Drive copy). */
async function requireOwnLink(userId: string, fileId: string) {
  const link = await db.driveLink.findUnique({ where: { fileId } });
  if (!link || link.userId !== userId) throw AppError.notFound("This file is not linked to your Google Drive");
  return link;
}

// ─── Account ─────────────────────────────────────────────────────────────────

export interface DriveStatus {
  enabled: boolean;
  connected: boolean;
  /** Linked, but the Drive checkbox was unticked on Google's consent screen. */
  scopeMissing: boolean;
  linkedFiles: number;
  failedFiles: number;
}

export const getDriveStatus = safeAction(async (): Promise<DriveStatus> => {
  const session = await requireSession();
  if (!googleDriveEnabled) {
    return { enabled: false, connected: false, scopeMissing: false, linkedFiles: 0, failedFiles: 0 };
  }
  const userId = session.user.id;
  const [account, linkedFiles, failedFiles] = await Promise.all([
    getDriveConnection(userId),
    db.driveLink.count({ where: { userId } }),
    db.driveLink.count({ where: { userId, status: "ERROR" } }),
  ]);
  return {
    enabled: true,
    connected: !!account,
    scopeMissing: !!account && !hasDriveScope(account.scope),
    linkedFiles,
    failedFiles,
  };
});

/** Re-queue every failed link of the caller (e.g. after reconnecting). */
export const retryFailedDriveSyncs = safeAction(async () => {
  const session = await requireSession();
  requireEnabled();
  await requireConnected(session.user.id);
  const failed = await db.driveLink.findMany({
    where: { userId: session.user.id, status: "ERROR" },
    select: { fileId: true },
  });
  if (failed.length) await queueDriveSyncFiles(...failed.map((l) => l.fileId));
  return { queued: failed.length };
});

/**
 * Disconnect Google Drive: optionally delete the Drive copies, revoke the
 * grant at Google, unlink the account and drop every link.
 */
export const disconnectGoogleDrive = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  requireEnabled();
  const { removeCopies } = z.object({ removeCopies: z.boolean() }).parse(payload);
  const userId = session.user.id;

  let removed = 0;
  let failed = 0;
  if (removeCopies) {
    const links = await db.driveLink.findMany({
      where: { userId, driveFileId: { not: null } },
      select: { driveFileId: true },
    });
    // Small batches: polite to the Drive API, bounded request time.
    for (let i = 0; i < links.length; i += 5) {
      const results = await Promise.allSettled(
        links.slice(i, i + 5).map((l) => deleteDriveFile(userId, l.driveFileId!)),
      );
      for (const r of results) r.status === "fulfilled" ? removed++ : failed++;
    }
  }

  await revokeGoogleGrant(userId);
  const account = await getDriveConnection(userId);
  if (account) {
    await auth.api.unlinkAccount({
      body: { providerId: "google", accountId: account.accountId },
      headers: await headers(),
    });
  }
  const { count } = await db.driveLink.deleteMany({ where: { userId } });

  await recordAudit({
    action: "drive.disconnect",
    targetType: "user",
    targetId: userId,
    metadata: { links: count, copiesRemoved: removed, copiesFailed: failed },
  });
  return { unlinked: count, removed, failed };
});

// ─── Per file ────────────────────────────────────────────────────────────────

export interface FileDriveState {
  enabled: boolean;
  /** The viewer may link this file (owns it). */
  canLink: boolean;
  connected: boolean;
  hasPassword: boolean;
  link: {
    /** The viewer holds the Drive copy and may manage it. */
    mine: boolean;
    status: "PENDING" | "SYNCED" | "ERROR";
    sharing: "PRIVATE" | "PUBLIC";
    webViewLink: string | null;
    lastError: string | null;
    syncedAt: string | null;
  } | null;
}

/** Drive state of a file for the detail page. Requires read access. */
export const getFileDriveState = safeAction(async (payload: unknown): Promise<FileDriveState> => {
  const session = await requireSession();
  const { fileId } = fileIdSchema.parse(payload);
  const none: FileDriveState = { enabled: false, canLink: false, connected: false, hasPassword: false, link: null };
  if (!googleDriveEnabled) return none;

  const userId = session.user.id;
  await requireAccess({ id: userId, role: session.user.role as Role }, fileId, "GUEST");

  const [file, link, account] = await Promise.all([
    db.file.findUnique({ where: { id: fileId }, select: { ownerId: true, accessPasswordHash: true } }),
    db.driveLink.findUnique({ where: { fileId } }),
    getDriveConnection(userId),
  ]);
  if (!file) throw AppError.notFound("File not found");

  const mine = link?.userId === userId;
  return {
    enabled: true,
    canLink: file.ownerId === userId,
    connected: !!account && hasDriveScope(account.scope),
    hasPassword: !!file.accessPasswordHash,
    link: link
      ? {
          mine,
          status: link.status,
          sharing: link.sharing,
          // A private copy only opens for its Google owner; never leak its URL.
          webViewLink: mine || link.sharing === "PUBLIC" ? link.webViewLink : null,
          lastError: mine ? link.lastError : null,
          syncedAt: link.syncedAt?.toISOString() ?? null,
        }
      : null,
  };
});

/** A public Drive link would bypass the file's access password. */
function assertSharingAllowed(sharing: "PRIVATE" | "PUBLIC", hasPassword: boolean) {
  if (sharing === "PUBLIC" && hasPassword) {
    throw AppError.badRequest("Remove the file's access password before sharing it publicly on Google Drive");
  }
}

/** Mirror one of the caller's files to their Google Drive. */
export const linkFileToDrive = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  requireEnabled();
  const { fileId, sharing } = z
    .object({ fileId: z.string().min(1), sharing: sharingSchema })
    .parse(payload);
  const userId = session.user.id;

  const file = await db.file.findUnique({
    where: { id: fileId },
    select: { ownerId: true, deletedAt: true, accessPasswordHash: true, driveLink: { select: { id: true } } },
  });
  if (!file || file.deletedAt) throw AppError.notFound("File not found");
  if (file.ownerId !== userId) throw AppError.forbidden("Only the file's owner can link it to Google Drive");
  if (file.driveLink) throw AppError.conflict("This file is already linked to Google Drive");
  assertSharingAllowed(sharing, !!file.accessPasswordHash);
  await requireConnected(userId);

  await db.driveLink.create({ data: { fileId, userId, sharing } });
  await queueDriveSyncFiles(fileId);
  await recordAudit({ action: "drive.link", targetType: "file", targetId: fileId, metadata: { sharing } });
  return { fileId };
});

/** Switch the Drive copy between private and public-link sharing. */
export const setDriveSharing = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  requireEnabled();
  const { fileId, sharing } = z
    .object({ fileId: z.string().min(1), sharing: sharingSchema })
    .parse(payload);
  const link = await requireOwnLink(session.user.id, fileId);
  const file = await db.file.findUnique({ where: { id: fileId }, select: { accessPasswordHash: true } });
  assertSharingAllowed(sharing, !!file?.accessPasswordHash);

  if (link.sharing !== sharing) {
    await db.driveLink.update({ where: { id: link.id }, data: { sharing, status: "PENDING" } });
    await queueDriveSyncFiles(fileId);
    await recordAudit({ action: "drive.sharing", targetType: "file", targetId: fileId, metadata: { sharing } });
  }
  return { fileId };
});

/** Re-run the sync for a link (after an error). */
export const retryDriveSync = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  requireEnabled();
  const { fileId } = fileIdSchema.parse(payload);
  const link = await requireOwnLink(session.user.id, fileId);
  await requireConnected(session.user.id);
  await db.driveLink.update({ where: { id: link.id }, data: { status: "PENDING" } });
  await queueDriveSyncFiles(fileId);
  return { fileId };
});

/** Stop mirroring a file; optionally delete its copy from Google Drive. */
export const unlinkFileFromDrive = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  requireEnabled();
  const { fileId, removeCopy } = z
    .object({ fileId: z.string().min(1), removeCopy: z.boolean() })
    .parse(payload);
  const link = await requireOwnLink(session.user.id, fileId);

  await db.driveLink.delete({ where: { id: link.id } });
  if (removeCopy && link.driveFileId) {
    await enqueueJob({
      type: "DRIVE_SYNC",
      payload: { op: "delete", userId: link.userId, driveFileId: link.driveFileId },
      maxAttempts: 6,
    });
  }
  await recordAudit({ action: "drive.unlink", targetType: "file", targetId: fileId, metadata: { removeCopy } });
  return { fileId };
});
