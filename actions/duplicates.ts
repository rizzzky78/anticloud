"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";
import { present } from "@/lib/api/types";

/**
 * File integrity (R12.2): a thin wrapper over the Rust API, which checks read access and
 * returns the checksum with the readable duplicates.
 */

const fileIdSchema = z.object({ fileId: z.string().min(1) });

/** Checksum and readable duplicates of a file. Requires read access. */
export const getFileIntegrity = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  const integrity = await call(
    api.GET("/api/v1/files/{id}/integrity", { params: { path: { id: fileId } } }),
  );
  /** `sha256: null` = not computed yet; the component reads `undefined` as still loading. */
  return { sha256: integrity.sha256 ?? null, duplicates: integrity.duplicates.map(present) };
});
