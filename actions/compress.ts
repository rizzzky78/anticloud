"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Compression (R12.2): thin wrappers over the Rust API, which checks write access, refuses
 * already-compressed types, queues the job and performs the derivative swap.
 */

const compressSchema = z.object({ fileId: z.string().min(1) });

/** Queue a compressed derivative of a file; returns the job to poll. */
export const compress = safeAction(async (payload: unknown) => {
  const { fileId } = compressSchema.parse(payload);
  return call(api.POST("/api/v1/files/{id}/compress", { params: { path: { id: fileId } } }));
});

const promoteSchema = z.object({ derivativeId: z.string().min(1) });

/**
 * Promote a derivative file to be the primary (canonical) version. The original binary is
 * kept as a derivative, so this can be reversed.
 */
export const promoteDerivative = safeAction(async (payload: unknown) => {
  const { derivativeId } = promoteSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/promote-derivative", { params: { path: { id: derivativeId } } }),
  );
});
