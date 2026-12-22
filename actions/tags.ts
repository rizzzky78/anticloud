"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Tag actions: thin wrappers over the Rust API (RUST_MIGRATION.md R12.2). Zod is a cheap
 * first pass for the UX message; Rust re-validates, enforces contributor access and the
 * read-only lock, refreshes search and audits, and its error is returned as-is.
 */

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

/** Add a tag to a file (`POST /api/v1/files/{id}/tags`). */
export const addTag = safeAction(async (payload: z.infer<typeof addTagSchema>) => {
  const { fileId, value } = addTagSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/tags", { params: { path: { id: fileId } }, body: { value } }),
  );
});

/** Remove a tag from a file; idempotent (`DELETE /api/v1/files/{id}/tags/{tag}`). */
export const removeTag = safeAction(async (payload: z.infer<typeof removeTagSchema>) => {
  const { fileId, value } = removeTagSchema.parse(payload);
  return call(
    api.DELETE("/api/v1/files/{id}/tags/{tag}", { params: { path: { id: fileId, tag: value } } }),
  );
});
