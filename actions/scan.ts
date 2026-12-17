"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { recordAudit } from "@/lib/audit";
import { bustFileMeta } from "@/lib/file-meta";
import { clamavEnabled } from "@/lib/env";
import { queueScan } from "@/lib/scan";
import { queueThumbnail } from "@/lib/thumbnails";
import { queueDriveSyncFiles } from "@/lib/google-drive";
import { hardDeleteFile } from "@/lib/maintenance";
import { invalidateUserSearchCache } from "@/lib/search";

/**
 * Antivirus quarantine actions (plan/phase-25, step 25.7). SUPERADMIN only;
 * every action is written to the audit log.
 */

const fileIdSchema = z.object({ fileId: z.string().min(1) });

/** Rows processed per round trip by the bulk rescan. */
const BATCH_SIZE = 500;

/** Resolve the session and require SUPERADMIN, returning the actor id. */
async function requireSuperadmin(): Promise<string> {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();
  if ((session.user.role as string) !== "SUPERADMIN") throw AppError.forbidden();
  return session.user.id;
}

function requireScanner(): void {
  if (!clamavEnabled) {
    throw AppError.badRequest("Antivirus scanning is not configured (CLAMAV_HOST is unset)");
  }
}

/**
 * Scan one file's current content again: the row goes back to PENDING and a
 * VIRUS_SCAN job is queued for its object key.
 */
export const rescanFile = safeAction(async (payload: unknown) => {
  const actorId = await requireSuperadmin();
  requireScanner();
  const { fileId } = fileIdSchema.parse(payload);

  const file = await db.file.findUnique({
    where: { id: fileId },
    select: { objectKey: true, displayName: true, scanStatus: true },
  });
  if (!file) throw AppError.notFound("File not found");

  /** Guard on objectKey: a replace that landed meanwhile queued its own scan. */
  const { count } = await db.file.updateMany({
    where: { id: fileId, objectKey: file.objectKey },
    data: { scanStatus: "PENDING" },
  });
  if (count === 0) throw AppError.conflict("The file content changed; reload and try again");

  await queueScan(file.objectKey);
  await bustFileMeta(fileId);
  await invalidateUserSearchCache();
  await recordAudit({
    actorId,
    action: "file.scan.rescan",
    targetType: "file",
    targetId: fileId,
    metadata: { displayName: file.displayName, previousStatus: file.scanStatus },
  });
  return { fileId, scanStatus: "PENDING" as const };
});

/**
 * Mark a flagged file as a false positive. The status becomes CLEAN while
 * `scanSignature` is kept for history; a later replace is scanned as usual.
 * Follow-ups that a CLEAN verdict normally triggers (Drive push, preview) run here too.
 */
export const releaseFile = safeAction(async (payload: unknown) => {
  const actorId = await requireSuperadmin();
  const { fileId } = fileIdSchema.parse(payload);

  const file = await db.file.findUnique({
    where: { id: fileId },
    select: {
      objectKey: true,
      displayName: true,
      mimeType: true,
      size: true,
      scanStatus: true,
      scanSignature: true,
      scanEngine: true,
      thumbnailKey: true,
    },
  });
  if (!file) throw AppError.notFound("File not found");
  if (file.scanStatus !== "INFECTED") {
    throw AppError.badRequest("Only files flagged as infected can be released");
  }

  const { count } = await db.file.updateMany({
    where: { id: fileId, objectKey: file.objectKey, scanStatus: "INFECTED" },
    data: { scanStatus: "CLEAN" },
  });
  if (count === 0) throw AppError.conflict("The file changed; reload and try again");

  await bustFileMeta(fileId);
  await invalidateUserSearchCache();
  await recordAudit({
    actorId,
    action: "file.scan.released",
    targetType: "file",
    targetId: fileId,
    metadata: {
      displayName: file.displayName,
      signature: file.scanSignature,
      scanEngine: file.scanEngine,
      objectKey: file.objectKey,
    },
  });

  /** Independent follow-ups: a queue hiccup must not undo a recorded release. */
  await Promise.allSettled([
    queueDriveSyncFiles(fileId),
    file.thumbnailKey
      ? Promise.resolve()
      : queueThumbnail({
          id: fileId,
          mimeType: file.mimeType,
          size: file.size,
          displayName: file.displayName,
        }),
  ]);
  return { fileId, scanStatus: "CLEAN" as const };
});

/**
 * Explicit row type for the rescan batches: `cursor` is assigned from the
 * batch and also feeds the query, which TypeScript cannot infer circularly.
 */
type ScanRow = { id: string; objectKey: string };

/**
 * Rescan every FAILED file and file version, typically after a clamd outage.
 * Walks the rows by id so a key that changed meanwhile can never loop.
 */
export const rescanFailed = safeAction(async () => {
  const actorId = await requireSuperadmin();
  requireScanner();

  let files = 0;
  let versions = 0;

  let cursor: string | undefined;
  for (;;) {
    const batch: ScanRow[] = await db.file.findMany({
      where: { scanStatus: "FAILED" },
      select: { id: true, objectKey: true },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;
    for (const row of batch) {
      const { count } = await db.file.updateMany({
        where: { id: row.id, objectKey: row.objectKey, scanStatus: "FAILED" },
        data: { scanStatus: "PENDING" },
      });
      if (count === 0) continue;
      await queueScan(row.objectKey);
      await bustFileMeta(row.id);
      files++;
    }
    cursor = batch[batch.length - 1].id;
  }

  cursor = undefined;
  for (;;) {
    const batch: ScanRow[] = await db.fileVersion.findMany({
      where: { scanStatus: "FAILED" },
      select: { id: true, objectKey: true },
      orderBy: { id: "asc" },
      take: BATCH_SIZE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;
    for (const row of batch) {
      const { count } = await db.fileVersion.updateMany({
        where: { id: row.id, objectKey: row.objectKey, scanStatus: "FAILED" },
        data: { scanStatus: "PENDING" },
      });
      if (count === 0) continue;
      await queueScan(row.objectKey);
      versions++;
    }
    cursor = batch[batch.length - 1].id;
  }

  if (files > 0) await invalidateUserSearchCache();

  await recordAudit({
    actorId,
    action: "file.scan.rescan_failed",
    targetType: "file",
    metadata: { files, versions },
  });
  return { files, versions };
});

/**
 * Permanently delete a quarantined file through the shared hard-delete flow
 * (`hardDeleteFile`: objects, versions, thumbnails, Drive copy). Unlike the
 * recycle-bin action, the file does not have to be soft-deleted first.
 */
export const deleteQuarantinedFile = safeAction(async (payload: unknown) => {
  const actorId = await requireSuperadmin();
  const { fileId } = fileIdSchema.parse(payload);

  const file = await db.file.findUnique({
    where: { id: fileId },
    select: { displayName: true, scanStatus: true, scanSignature: true },
  });
  if (!file) throw AppError.notFound("File not found");
  if (file.scanStatus !== "INFECTED" && file.scanStatus !== "FAILED") {
    throw AppError.badRequest("Only quarantined files can be deleted from here");
  }

  await hardDeleteFile(fileId);
  await invalidateUserSearchCache();
  await recordAudit({
    actorId,
    action: "file.hard_delete",
    targetType: "file",
    targetId: fileId,
    metadata: {
      displayName: file.displayName,
      scanStatus: file.scanStatus,
      signature: file.scanSignature,
      source: "quarantine",
    },
  });
  return { fileId };
});
