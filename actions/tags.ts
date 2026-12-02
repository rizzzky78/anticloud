"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { requireContributor } from "@/lib/permissions";
import { recordAudit } from "@/lib/audit";

// ─── Schemas ─────────────────────────────────────────────────────────────────

const addTagSchema = z.object({
  fileId: z.string().min(1),
  value: z
    .string()
    .min(1)
    .max(64)
    .toLowerCase()
    .regex(/^[\w\-]+$/, "Tags may only contain letters, numbers, hyphens and underscores"),
});

const removeTagSchema = z.object({
  fileId: z.string().min(1),
  value: z.string().min(1).max(64).toLowerCase(),
});

import { updateSearchVector, invalidateUserSearchCache } from "@/lib/search";
import { bustTagSuggestions } from "@/lib/tags";

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Add a tag to a file.
 *
 * - Requires collaborator access (manager, grantee, or mentioned user).
 * - Rejects if the file is `isReadOnly`.
 * - Upserts the `Tag` row (by unique value) and the `FileTag` junction.
 * - Invalidates cached tag suggestions and search results.
 */
export const addTag = safeAction(async (payload: z.infer<typeof addTagSchema>) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, value } = addTagSchema.parse(payload);

  // Permission gate: VIEWER or higher.
  await requireContributor(session.user as any, fileId);

  // Reject read-only files.
  const file = await db.file.findUnique({
    where: { id: fileId },
    select: { isReadOnly: true },
  });
  if (!file) throw AppError.notFound("File not found");
  if (file.isReadOnly) throw AppError.readOnly("Cannot tag a read-only file");

  // Upsert Tag + FileTag in a transaction.
  await db.$transaction(async (tx) => {
    const tag = await tx.tag.upsert({
      where: { value },
      create: { value },
      update: {},
      select: { id: true },
    });

    await tx.fileTag.upsert({
      where: { fileId_tagId: { fileId, tagId: tag.id } },
      create: { fileId, tagId: tag.id },
      update: {},
    });
  });

  await updateSearchVector(fileId);
  await Promise.all([invalidateUserSearchCache(), bustTagSuggestions()]);

  await recordAudit({
    actorId: session.user.id,
    action: "tag.add",
    targetType: "file",
    targetId: fileId,
    metadata: { tag: value },
  });

  return { success: true };
});

/**
 * Remove a tag from a file.
 *
 * - Requires at least VIEWER access.
 * - Rejects if the file is `isReadOnly`.
 * - Deletes the `FileTag` junction row (the `Tag` itself is preserved).
 * - Invalidates cached tag suggestions and search results.
 */
export const removeTag = safeAction(async (payload: z.infer<typeof removeTagSchema>) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId, value } = removeTagSchema.parse(payload);

  await requireContributor(session.user as any, fileId);

  const file = await db.file.findUnique({
    where: { id: fileId },
    select: { isReadOnly: true },
  });
  if (!file) throw AppError.notFound("File not found");
  if (file.isReadOnly) throw AppError.readOnly("Cannot modify tags on a read-only file");

  // Resolve tag id.
  const tag = await db.tag.findUnique({ where: { value }, select: { id: true } });
  if (!tag) return { success: true }; // idempotent — tag didn't exist

  await db.fileTag.deleteMany({
    where: { fileId, tagId: tag.id },
  });

  await updateSearchVector(fileId);
  await Promise.all([invalidateUserSearchCache(), bustTagSuggestions()]);

  await recordAudit({
    actorId: session.user.id,
    action: "tag.remove",
    targetType: "file",
    targetId: fileId,
    metadata: { tag: value },
  });

  return { success: true };
});
