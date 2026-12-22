"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Stars (R12.2): thin wrappers over the Rust API. Zod is a cheap first pass for the UX
 * message; Rust re-validates, checks access and owns the error codes and messages.
 */

const starSchema = z.object({ fileId: z.string().min(1), starred: z.boolean() });
const fileIdSchema = z.object({ fileId: z.string().min(1) });

/** Star or unstar a file the caller can read. Idempotent. */
export const setStarred = safeAction(async (payload: unknown) => {
  const { fileId, starred } = starSchema.parse(payload);
  return call(
    api.PUT("/api/v1/files/{id}/star", { params: { path: { id: fileId } }, body: { starred } }),
  );
});

/** Whether the caller starred a file. */
export const isStarred = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(api.GET("/api/v1/files/{id}/star", { params: { path: { id: fileId } } }));
});
