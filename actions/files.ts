"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";
import { displayNameSchema, folderPathSchema } from "@/lib/paths";

/**
 * File mutations (R12.2): thin wrappers over the Rust API. Zod shapes the UX message; Rust
 * re-validates, checks write access and the read-only flag, and runs the follow-ups (caches,
 * search index, Drive sync, audit).
 */

const renameSchema = z.object({
  fileId: z.string().min(1),
  displayName: displayNameSchema,
});

/** Rename a file's user-visible display name. The stored object is never touched. */
export const renameFile = safeAction(async (payload: unknown) => {
  const { fileId, displayName } = renameSchema.parse(payload);
  return call(
    api.PATCH("/api/v1/files/{id}", { params: { path: { id: fileId } }, body: { displayName } }),
  );
});

const moveSchema = z.object({
  fileId: z.string().min(1),
  folderPath: folderPathSchema,
});

/** Move a file to a different virtual folder path. The stored object is never touched. */
export const moveFile = safeAction(async (payload: unknown) => {
  const { fileId, folderPath } = moveSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/move", { params: { path: { id: fileId } }, body: { folderPath } }),
  );
});

const visibilitySchema = z.object({
  fileId: z.string().min(1),
  visibility: z.enum(["PUBLIC", "PRIVATE"]),
});

/**
 * Change a file's visibility. PUBLIC files are readable by every signed-in user and by
 * anonymous visitors; PRIVATE only by the owner and grantees. Not blocked by the read-only
 * flag: visibility is an access setting, not content.
 */
export const setVisibility = safeAction(async (payload: unknown) => {
  const { fileId, visibility } = visibilitySchema.parse(payload);
  return call(
    api.PUT("/api/v1/files/{id}/visibility", {
      params: { path: { id: fileId } },
      body: { visibility },
    }),
  );
});
