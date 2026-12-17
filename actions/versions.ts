"use server";

import { z } from "zod";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { requireAccess } from "@/lib/permissions";
import { assertEditAccess, assertNotReadOnly, assertWriteAccess } from "@/lib/file-access";
import { recordAudit } from "@/lib/audit";
import { notifyFileOwner } from "@/lib/notify";
import { invalidateUserSearchCache } from "@/lib/search";
import {
  deleteFileVersion,
  listFileVersions,
  restoreFileVersion,
  type FileVersionEntry,
} from "@/lib/versions";

const fileIdSchema = z.object({ fileId: z.string().min(1) });
const versionIdSchema = z.object({ versionId: z.string().min(1) });

/** Version history of a file, newest first. Requires read access. */
export const getFileVersions = safeAction(async (payload: unknown): Promise<FileVersionEntry[]> => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = fileIdSchema.parse(payload);
  await requireAccess({ id: session.user.id, role: session.user.role as Role }, fileId, "VIEWER");
  return listFileVersions(fileId, session.user.id);
});

async function loadVersionForWrite(versionId: string, mode: "edit" | "manage") {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const version = await db.fileVersion.findUnique({
    where: { id: versionId },
    select: { id: true, fileId: true, version: true },
  });
  if (!version) throw AppError.notFound("Version not found");

  const file =
    mode === "edit"
      ? await assertEditAccess(session.user, version.fileId)
      : await assertWriteAccess(session.user, version.fileId);
  assertNotReadOnly(file, session.user.role as string | undefined);
  return { session, version };
}

/**
 * Restore a historical version as the live content (EDITOR+). The current
 * content is kept in history, so a restore can itself be undone.
 */
export const restoreVersion = safeAction(async (payload: unknown) => {
  const { versionId } = versionIdSchema.parse(payload);
  const { session, version } = await loadVersionForWrite(versionId, "edit");

  const result = await restoreFileVersion(versionId, session.user.id);
  await invalidateUserSearchCache();
  await notifyFileOwner(version.fileId, session.user, "FILE_UPDATE", (name) =>
    `${session.user.name} restored version ${version.version} of "${name}".`,
  ).catch(() => {});
  await recordAudit({
    actorId: session.user.id,
    action: "file.version_restore",
    targetType: "file",
    targetId: version.fileId,
    metadata: { restoredVersion: version.version },
  });
  return result;
});

/** Permanently delete one historical version. Managers only. */
export const deleteVersion = safeAction(async (payload: unknown) => {
  const { versionId } = versionIdSchema.parse(payload);
  const { session, version } = await loadVersionForWrite(versionId, "manage");

  const result = await deleteFileVersion(versionId);
  await recordAudit({
    actorId: session.user.id,
    action: "file.version_delete",
    targetType: "file",
    targetId: version.fileId,
    metadata: { version: version.version },
  });
  return result;
});
