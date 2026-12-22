"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";
import { toFileVersionEntry } from "@/lib/api/types";

/**
 * Version history (R12.2): thin wrappers over the Rust API. Rust checks access (VIEWER to
 * list, EDITOR to restore, manager to delete), the read-only flag, and records the audit
 * entries and owner notification.
 */

const fileIdSchema = z.object({ fileId: z.string().min(1) });
const versionIdSchema = z.object({ versionId: z.string().min(1) });

/** Version history of a file, newest first. Requires read access. */
export const getFileVersions = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  const versions = await call(
    api.GET("/api/v1/files/{id}/versions", { params: { path: { id: fileId } } }),
  );
  return versions.map(toFileVersionEntry);
});

/**
 * Restore a historical version as the live content (EDITOR+). The current content is kept in
 * history, so a restore can itself be undone.
 */
export const restoreVersion = safeAction(async (payload: unknown) => {
  const { versionId } = versionIdSchema.parse(payload);
  return call(
    api.POST("/api/v1/versions/{vid}/restore", { params: { path: { vid: versionId } } }),
  );
});

/** Permanently delete one historical version. Managers only. */
export const deleteVersion = safeAction(async (payload: unknown) => {
  const { versionId } = versionIdSchema.parse(payload);
  return call(api.DELETE("/api/v1/versions/{vid}", { params: { path: { vid: versionId } } }));
});
