"use server";

import { z } from "zod";
import type { Role, ScanStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { requireAccess } from "@/lib/permissions";

const scanStatusSchema = z.object({ fileId: z.string().min(1).max(128) });

/**
 * Current antivirus status of a file's content (plan/phase-25), polled by the
 * detail page while a scan is pending. Requires read access; the signature is
 * not returned here, the page reloads its own data once the status settles.
 */
export const getScanStatus = safeAction(async (
  payload: unknown,
): Promise<{ scanStatus: ScanStatus | null }> => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { fileId } = scanStatusSchema.parse(payload);
  await requireAccess({ id: session.user.id, role: session.user.role as Role }, fileId, "GUEST");

  const file = await db.file.findUnique({ where: { id: fileId }, select: { scanStatus: true } });
  if (!file) throw AppError.notFound("File not found");
  return { scanStatus: file.scanStatus };
});
