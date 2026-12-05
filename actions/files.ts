"use server";

import { z } from "zod";
import { Visibility } from "@prisma/client";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { assertWriteAccess, assertNotReadOnly } from "@/lib/file-access";
import { bustFileMeta } from "@/lib/file-meta";
import { invalidatePermCache } from "@/lib/permissions";
import { recordAudit } from "@/lib/audit";
import { displayNameSchema, folderPathSchema } from "@/lib/paths";
import { assertCanUpload } from "@/lib/folders";
import { queueDriveSyncFiles } from "@/lib/google-drive";
import type { Role } from "@prisma/client";

// ─── Shared helpers ───────────────────────────────────────────────────────────

type SessionUser = NonNullable<
  Awaited<ReturnType<typeof getCurrentUser>>
>["user"];

// ─── renameFile ───────────────────────────────────────────────────────────────

const renameSchema = z.object({
  fileId: z.string().min(1),
  displayName: displayNameSchema,
});

/**
 * Rename a file's user-visible display name.
 * Pure DB write — MinIO is never touched.
 */
export const renameFile = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, displayName } = renameSchema.parse(payload);
  const file = await assertWriteAccess(session.user as SessionUser, fileId);
  assertNotReadOnly(file, session.user.role as string | undefined);

  await db.file.update({
    where: { id: fileId },
    data: { displayName },
  });

  await bustFileMeta(fileId);
  await queueDriveSyncFiles(fileId);

  // Phase 8 Search refresh
  const { updateSearchVector, invalidateUserSearchCache } = await import("@/lib/search");
  await updateSearchVector(fileId);
  await invalidateUserSearchCache(session.user.id);
  
  await recordAudit({
    action: "file.rename",
    targetType: "file",
    targetId: fileId,
    metadata: { oldName: file.displayName, newName: displayName },
  });
  return { fileId };
});

// ─── moveFile ─────────────────────────────────────────────────────────────────

const moveSchema = z.object({
  fileId: z.string().min(1),
  folderPath: folderPathSchema,
});

/**
 * Move a file to a different virtual folder path.
 * Pure DB write — MinIO is never touched.
 */
export const moveFile = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, folderPath } = moveSchema.parse(payload);
  const file = await assertWriteAccess(session.user as SessionUser, fileId);
  assertNotReadOnly(file, session.user.role as string | undefined);
  await assertCanUpload({ id: session.user.id, role: session.user.role as Role }, folderPath);

  await db.file.update({
    where: { id: fileId },
    data: { folderPath },
  });

  await bustFileMeta(fileId);
  await queueDriveSyncFiles(fileId);
  // Folder grants are inherited, so a move can change who has access.
  await invalidatePermCache(null, fileId);
  const { invalidateUserSearchCache } = await import("@/lib/search");
  await invalidateUserSearchCache();
  await recordAudit({
    action: "file.move",
    targetType: "file",
    targetId: fileId,
    metadata: { oldPath: file.folderPath, newPath: folderPath },
  });
  return { fileId };
});

// ─── setVisibility ────────────────────────────────────────────────────────────

const visibilitySchema = z.object({
  fileId: z.string().min(1),
  visibility: z.nativeEnum(Visibility),
});

/**
 * Change a file's visibility. PUBLIC files are readable by every signed-in
 * user and by anonymous visitors; PRIVATE only by the owner and grantees.
 * Changing visibility invalidates the permission cache for the file so that
 * all cached decisions derived from the old visibility are evicted.
 */
export const setVisibility = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, visibility } = visibilitySchema.parse(payload);
  await assertWriteAccess(session.user as SessionUser, fileId);
  // setVisibility is not blocked by isReadOnly — visibility is an access control
  // setting, not file content. Only content mutations check isReadOnly.

  await db.file.update({
    where: { id: fileId },
    data: { visibility },
  });

  await bustFileMeta(fileId);
  // Visibility change invalidates ALL cached permission decisions for this file.
  await invalidatePermCache(null, fileId);
  const { invalidateUserSearchCache } = await import("@/lib/search");
  await invalidateUserSearchCache();

  await recordAudit({
    action: "file.visibility",
    targetType: "file",
    targetId: fileId,
    metadata: { visibility },
  });
  return { fileId };
});
