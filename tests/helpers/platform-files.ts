import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { invalidatePermCache } from "@/lib/permissions";

/**
 * Collaboration fixtures on real rows. Writes go straight to the tables the
 * sharing actions write (those actions are covered by their own suite), then
 * bust the permission cache exactly as the actions do.
 */

/** Grant a file-level share tier (VIEWER / EDITOR / ADMIN = manager). */
export async function grantFile(fileId: string, userId: string, role: Extract<Role, "VIEWER" | "EDITOR" | "ADMIN">, expiresAt?: Date) {
  await db.filePermission.upsert({
    where: { fileId_userId: { fileId, userId } },
    update: { role, expiresAt: expiresAt ?? null },
    create: { fileId, userId, role, expiresAt: expiresAt ?? null },
  });
  await invalidatePermCache(userId, fileId);
}

/** Change file flags (read-only, mention restriction, visibility). */
export async function setFileFlags(
  fileId: string,
  data: { isReadOnly?: boolean; isMentionRestricted?: boolean; visibility?: "PRIVATE" | "PUBLIC"; deletedAt?: Date | null },
) {
  await db.file.update({ where: { id: fileId }, data });
  await invalidatePermCache(null, fileId);
}
