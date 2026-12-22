"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { FILE_PASSWORD_MAX, FILE_PASSWORD_MIN } from "@/lib/password-policy";
import { safeAction } from "@/lib/result";

/**
 * File configuration and lifecycle actions: thin wrappers over the Rust API
 * (RUST_MIGRATION.md R12.2). Zod is a cheap first pass for the UX message; Rust checks access,
 * the read-only lock and the recovery window, busts caches, queues Drive sync, audits, and its
 * error is returned as-is.
 */

const fileIdSchema = z.object({ fileId: z.string().min(1) });

const setTTLSchema = z.object({
  fileId: z.string().min(1),
  /** ISO-8601 datetime string, or null to clear the TTL. */
  expiresAt: z.iso.datetime().nullable(),
});

const bulkFileIdsSchema = z.object({
  fileIds: z.array(z.string().min(1)).min(1).max(200),
});

const setReadOnlySchema = z.object({
  fileId: z.string().min(1),
  isReadOnly: z.boolean(),
});

const setMentionRestrictedSchema = z.object({
  fileId: z.string().min(1),
  isMentionRestricted: z.boolean(),
});

/** Same rule as `lib/file-password.ts#filePasswordSchema`: length in code points. */
const filePasswordSchema = z.string().refine(
  (v) => {
    const len = Array.from(v).length;
    return len >= FILE_PASSWORD_MIN && len <= FILE_PASSWORD_MAX;
  },
  { message: `Password must be ${FILE_PASSWORD_MIN}-${FILE_PASSWORD_MAX} characters` },
);

const setPasswordSchema = z.object({
  fileId: z.string().min(1),
  /** null clears the password. */
  password: filePasswordSchema.nullable(),
});

/** The password bound counts UTF-16 units: a code point takes up to two. */
const unlockSchema = z.object({
  fileId: z.string().min(1).max(64),
  password: z.string().min(1).max(FILE_PASSWORD_MAX * 2),
});

/** Set or clear a file's TTL; not blocked by read-only (`PUT /api/v1/files/{id}/ttl`). */
export const setTTL = safeAction(async (payload: unknown) => {
  const { fileId, expiresAt } = setTTLSchema.parse(payload);
  return call(
    api.PUT("/api/v1/files/{id}/ttl", { params: { path: { id: fileId } }, body: { expiresAt } }),
  );
});

/** Move a file to the recycle bin (`DELETE /api/v1/files/{id}`). */
export const softDeleteFile = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(api.DELETE("/api/v1/files/{id}", { params: { path: { id: fileId } } }));
});

/**
 * Move several files to the recycle bin; each is checked on its own, so the result lists the
 * ids that succeeded and the ones that failed with a reason (`POST /api/v1/files/bulk-delete`).
 */
export const bulkSoftDeleteFiles = safeAction(async (payload: unknown) => {
  const { fileIds } = bulkFileIdsSchema.parse(payload);
  return call(api.POST("/api/v1/files/bulk-delete", { body: { fileIds } }));
});

/** Recover a soft-deleted file; SUPERADMIN only (`POST /api/v1/files/{id}/recover`). */
export const recoverFile = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(api.POST("/api/v1/files/{id}/recover", { params: { path: { id: fileId } } }));
});

/** Restore a file from the caller's recycle bin (`POST /api/v1/files/{id}/restore`). */
export const restoreFile = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(api.POST("/api/v1/files/{id}/restore", { params: { path: { id: fileId } } }));
});

/**
 * Generate or rotate the permanent URL token; the URL is built on the origin the caller is on
 * and serves only while the file is public (`POST /api/v1/files/{id}/permanent-token`).
 */
export const generatePermanentToken = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/permanent-token", { params: { path: { id: fileId } } }),
  );
});

/** Revoke the permanent URL token (`DELETE /api/v1/files/{id}/permanent-token`). */
export const revokePermanentToken = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(
    api.DELETE("/api/v1/files/{id}/permanent-token", { params: { path: { id: fileId } } }),
  );
});

/** Set or lift the read-only flag (`PUT /api/v1/files/{id}/read-only`). */
export const setReadOnly = safeAction(async (payload: unknown) => {
  const { fileId, isReadOnly } = setReadOnlySchema.parse(payload);
  return call(
    api.PUT("/api/v1/files/{id}/read-only", {
      params: { path: { id: fileId } },
      body: { isReadOnly },
    }),
  );
});

/** Enable or disable mention-restricted access (`PUT /api/v1/files/{id}/mention-restricted`). */
export const setMentionRestricted = safeAction(async (payload: unknown) => {
  const { fileId, isMentionRestricted } = setMentionRestrictedSchema.parse(payload);
  return call(
    api.PUT("/api/v1/files/{id}/mention-restricted", {
      params: { path: { id: fileId } },
      body: { isMentionRestricted },
    }),
  );
});

/**
 * Permanently delete a file already in the recycle bin, binary and derived objects included
 * (`DELETE /api/v1/files/{id}/permanent`).
 */
export const deleteFilePermanently = safeAction(async (payload: unknown) => {
  const { fileId } = fileIdSchema.parse(payload);
  return call(
    api.DELETE("/api/v1/files/{id}/permanent", { params: { path: { id: fileId } } }),
  );
});

/** Set, change or clear a file's access password; managers only (`PUT /api/v1/files/{id}/password`). */
export const setFilePassword = safeAction(async (payload: unknown) => {
  const { fileId, password } = setPasswordSchema.parse(payload);
  return call(
    api.PUT("/api/v1/files/{id}/password", { params: { path: { id: fileId } }, body: { password } }),
  );
});

/**
 * Unlock a password-protected file for this browser, with or without a session
 * (`POST /api/v1/files/{id}/unlock`). Rust rate-limits the attempts and sets the unlock
 * cookie, which `lib/api/client.ts` relays to the browser.
 */
export const unlockFile = safeAction(async (payload: unknown): Promise<{ ok: boolean; message?: string }> => {
  const { fileId, password } = unlockSchema.parse(payload);
  const result = await call(
    api.POST("/api/v1/files/{id}/unlock", { params: { path: { id: fileId } }, body: { password } }),
  );
  return result.message ? { ok: result.ok, message: result.message } : { ok: result.ok };
});
