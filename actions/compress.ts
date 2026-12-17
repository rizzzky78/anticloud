"use server";

import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { assertWriteAccess } from "@/lib/file-access";
import { enqueueJob } from "@/lib/jobs";
import { recordAudit } from "@/lib/audit";
import { db } from "@/lib/db";
import { bustFileMeta } from "@/lib/file-meta";
import { isAlreadyCompressed } from "@/lib/compression";

const compressSchema = z.object({
  fileId: z.string().min(1),
});

export const compress = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = compressSchema.parse(payload);
  
  // Need write access to compress (it creates a derived file owned by same user)
  const file = await assertWriteAccess(session.user as any, fileId);
  if (isAlreadyCompressed(file.mimeType)) {
    throw AppError.badRequest("This file type is already compressed");
  }

  const job = await enqueueJob({
    type: "COMPRESSION",
    payload: { fileId, userId: session.user.id },
    maxAttempts: 3,
  });

  await recordAudit({
    action: "file.compress",
    targetType: "file",
    targetId: fileId,
    metadata: { jobId: job.id },
  });

  return { jobId: job.id };
});

const promoteSchema = z.object({
  derivativeId: z.string().min(1),
});

/**
 * Promote a derivative file to be the primary (canonical) version.
 * Swaps binary details (objectKey, mimeType, size) in a transaction,
 * leaving the original uncompressed binary preserved as a derivative.
 */
export const promoteDerivative = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { derivativeId } = promoteSchema.parse(payload);
  const derivative = await db.file.findUnique({
    where: { id: derivativeId },
  });
  if (!derivative || !derivative.derivedFromId) {
    throw AppError.notFound("Derivative file not found");
  }

  const originalId = derivative.derivedFromId;
  
  // Assert write access to the original file
  await assertWriteAccess(session.user as any, originalId);
  const original = await db.file.findUnique({
    where: { id: originalId },
  });
  if (!original) throw AppError.notFound("Original file not found");

  // Swap objectKey, mimeType, size. objectKey is unique, so the derivative
  // releases its key to a temporary placeholder before the original takes it.
  await db.$transaction([
    db.file.update({
      where: { id: derivativeId },
      data: { objectKey: `swap/${derivativeId}` },
    }),
    db.file.update({
      where: { id: originalId },
      data: {
        objectKey: derivative.objectKey,
        mimeType: derivative.mimeType,
        size: derivative.size,
        scanStatus: derivative.scanStatus,
        scanSignature: derivative.scanSignature,
        scannedAt: derivative.scannedAt,
        scanEngine: derivative.scanEngine,
        thumbnailKey: null,
        thumbnailFailedAt: null,
      },
    }),
    db.file.update({
      where: { id: derivativeId },
      data: {
        objectKey: original.objectKey,
        mimeType: original.mimeType,
        size: original.size,
        scanStatus: original.scanStatus,
        scanSignature: original.scanSignature,
        scannedAt: original.scannedAt,
        scanEngine: original.scanEngine,
        displayName: `${original.displayName} (Original)`,
      },
    }),
  ]);

  if (original.thumbnailKey) {
    const { removeObjects } = await import("@/lib/storage");
    await removeObjects([original.thumbnailKey]).catch(() => {});
  }
  const { queueThumbnail } = await import("@/lib/thumbnails");
  await queueThumbnail({
    id: originalId,
    mimeType: derivative.mimeType,
    size: derivative.size,
    displayName: original.displayName,
  }).catch((err) => console.error(`[compress] Failed to queue thumbnail for ${originalId}:`, err));
  await bustFileMeta(originalId);
  await bustFileMeta(derivativeId);
  // Both files swapped content (and the derivative was renamed).
  const { queueDriveSyncFiles } = await import("@/lib/google-drive");
  await queueDriveSyncFiles(originalId, derivativeId);

  // Invalidate search vector and caches for the swap
  const { updateSearchVector, invalidateUserSearchCache } = await import("@/lib/search");
  await updateSearchVector(originalId);
  await updateSearchVector(derivativeId);
  await invalidateUserSearchCache(session.user.id);

  await recordAudit({
    action: "file.promote_derivative",
    targetType: "file",
    targetId: originalId,
    metadata: { derivativeId },
  });

  return { fileId: originalId };
});

