"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import type { components } from "@/lib/api/schema";
import { safeAction } from "@/lib/result";
import {
  displayNameSchema,
  folderPathSchema,
  sanitizeDisplayName,
  UPLOAD_CONFLICT_BATCH,
} from "@/lib/paths";

/**
 * Folders and folder shares (R12.2): thin wrappers over the Rust API. Zod is a cheap first
 * pass that shapes the UX message; Rust re-validates, resolves folder access (managers,
 * owners, dedication, isolation), takes the tree lock for renames and moves, and runs every
 * follow-up (caches, search, Drive, notifications, audit).
 */

type Schemas = components["schemas"];

/** What the caller may do with a folder (drives the folder toolbar). */
export type FolderInfo = Schemas["FolderAccess"];
/** An upload destination check (`checkUploadTarget`). */
export type UploadTargetCheck = Schemas["UploadTargetCheck"];
/** An upload that would land next to a visible file of the same name. */
export type UploadConflict = Schemas["UploadConflict"];
/** One live share on a folder. */
export type FolderShareItem = Schemas["FolderShareItem"];

const pathInput = z.object({ path: folderPathSchema });

const folderNameSchema = z
  .string()
  .max(256)
  .transform((v) => sanitizeDisplayName(v).slice(0, 128))
  .pipe(
    z
      .string()
      .min(1, "Folder name is required")
      .refine((v) => v !== "." && v !== "..", "Invalid folder name"),
  );

/** What the caller may do with a folder (drives the folder toolbar). */
export const getFolderInfo = safeAction(async (payload: unknown) => {
  const { path } = pathInput.parse(payload);
  return call(api.GET("/api/v1/folders/info", { params: { query: { path } } }));
});

/**
 * Every folder the caller can see, ancestors included, sorted: the choices offered by the
 * upload destination picker.
 */
export const listFolderTargets = safeAction(async () => {
  return call(api.GET("/api/v1/folders/targets"));
});

/**
 * Validate an upload destination before the upload starts: an existing path, or `newName` to
 * be created inside `path`. Never creates anything.
 */
export const checkUploadTarget = safeAction(async (payload: unknown) => {
  const { path, newName } = z
    .object({ path: folderPathSchema, newName: folderNameSchema.optional() })
    .parse(payload);
  return call(api.POST("/api/v1/folders/check-upload", { body: { path, newName } }));
});

const conflictInput = z.object({
  entries: z
    .array(z.object({ folderPath: folderPathSchema, name: displayNameSchema }))
    .min(1)
    .max(UPLOAD_CONFLICT_BATCH),
});

/**
 * Before an upload starts: which entries would land next to a file of the exact same name the
 * caller can see. Names of files the caller cannot see are never revealed.
 */
export const findUploadConflicts = safeAction(async (payload: unknown) => {
  const { entries } = conflictInput.parse(payload);
  return call(api.POST("/api/v1/folders/conflicts", { body: { entries } }));
});

const dedicationRoleSchema = z.enum(["VIEWER", "EDITOR", "ADMIN"]);

/** Dedication / isolation settings, as sent by the folder dialogs. */
const dedicationSchema = z.object({
  target: z
    .object({ type: z.enum(["user", "group"]), id: z.string().min(1).max(64) })
    .nullable(),
  role: dedicationRoleSchema.default("EDITOR"),
  isolated: z.boolean().default(false),
});

/** Create a folder inside `parentPath`, optionally dedicated to a user or group. */
export const createFolder = safeAction(async (payload: unknown) => {
  const { parentPath, name, dedication } = z
    .object({
      parentPath: folderPathSchema,
      name: folderNameSchema,
      dedication: dedicationSchema.optional(),
    })
    .parse(payload);
  return call(api.POST("/api/v1/folders", { body: { parentPath, name, dedication } }));
});

/**
 * Change a folder's dedication and isolation. Only the folder's owner or a superadmin may do
 * this; managers granted through a share may not.
 */
export const configureFolder = safeAction(async (payload: unknown) => {
  const body = dedicationSchema.extend({ path: folderPathSchema }).parse(payload);
  return call(api.PUT("/api/v1/folders/config", { body }));
});

/** Rename a folder in place; everything below it follows. */
export const renameFolder = safeAction(async (payload: unknown) => {
  const { path, name } = z.object({ path: folderPathSchema, name: folderNameSchema }).parse(payload);
  return call(api.POST("/api/v1/folders/rename", { body: { path, name } }));
});

/** Move a folder (and everything below it) under `newParentPath`. */
export const moveFolder = safeAction(async (payload: unknown) => {
  const { path, newParentPath } = z
    .object({ path: folderPathSchema, newParentPath: folderPathSchema })
    .parse(payload);
  return call(api.POST("/api/v1/folders/move", { body: { path, newParentPath } }));
});

/**
 * Delete a folder: every live file in its subtree goes to the recycle bin and the folder rows
 * are removed. Restored files reappear at their old path.
 */
export const deleteFolder = safeAction(async (payload: unknown) => {
  const { path } = pathInput.parse(payload);
  return call(api.DELETE("/api/v1/folders", { params: { query: { path } } }));
});

/** Shares on a folder (anyone who can manage it). */
export const listFolderShares = safeAction(async (payload: unknown) => {
  const { path } = pathInput.parse(payload);
  return call(api.GET("/api/v1/folders/shares", { params: { query: { path } } }));
});

const shareFolderSchema = z.object({
  path: folderPathSchema,
  targetType: z.enum(["user", "group"]),
  targetId: z.string().min(1),
  role: dedicationRoleSchema,
  expiresAt: z.iso
    .datetime()
    .nullable()
    .optional()
    .refine((v) => v == null || new Date(v).getTime() > Date.now(), {
      message: "Expiry must be in the future",
    }),
});

/** Share a folder (and everything in it) with a user or a group. */
export const shareFolder = safeAction(async (payload: unknown) => {
  const body = shareFolderSchema.parse(payload);
  return call(api.POST("/api/v1/folders/shares", { body }));
});

/** Remove one folder share. */
export const revokeFolderShare = safeAction(async (payload: unknown) => {
  const { shareId } = z.object({ shareId: z.string().min(1) }).parse(payload);
  return call(
    api.DELETE("/api/v1/folders/shares/{shareId}", { params: { path: { shareId } } }),
  );
});
