"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Antivirus quarantine actions (plan/phase-25, step 25.7; R12.2 wrappers). Rust enforces
 * SUPERADMIN, the scanner requirement and the content-changed guards, and writes every action
 * to the audit log.
 */

const fileIdSchema = z.object({ fileId: z.string().min(1) });

/**
 * Scan one file's current content again: a scan is queued and the file goes back to PENDING,
 * except that an INFECTED file stays blocked until the new verdict.
 */
export const rescanFile = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(api.POST("/api/v1/files/{id}/rescan", { params: { path: { id: fileId } } }));
});

/**
 * Mark a flagged file as a false positive: CLEAN, with the signature kept for history. The
 * follow-ups a CLEAN verdict triggers (Drive push, preview) run too.
 */
export const releaseFile = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(
    api.POST("/api/v1/admin/quarantine/{id}/release", { params: { path: { id: fileId } } }),
  );
});

/** Rescan every FAILED file and file version, typically after a clamd outage. */
export const rescanFailed = safeAction(async () => {
  return call(api.POST("/api/v1/admin/quarantine/rescan-failed"));
});

/**
 * Permanently delete a quarantined (INFECTED or FAILED) file through the shared hard-delete
 * flow. Unlike the recycle-bin action, the file does not have to be soft-deleted first.
 */
export const deleteQuarantinedFile = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(api.DELETE("/api/v1/admin/quarantine/{id}", { params: { path: { id: fileId } } }));
});
