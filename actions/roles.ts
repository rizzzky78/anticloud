"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * System roles and per-file user grants, thin wrappers over the Rust API (RUST_MIGRATION.md
 * R7.1, R8.2, R12.2). Zod is a first pass for the UX message only; Rust re-validates, applies
 * every permission rule and audit, and its error is returned as it is.
 */

const setSystemRoleSchema = z.object({
  userId: z.string(),
  /** EDITOR is a file-level share tier only, never a system role. */
  newRole: z.enum(["SUPERADMIN", "ADMIN", "VIEWER", "GUEST"]),
});

export const setSystemRole = safeAction(async (payload: unknown) => {
  const { userId, newRole } = setSystemRoleSchema.parse(payload);
  return call(
    api.PUT("/api/v1/admin/users/{id}/role", {
      params: { path: { id: userId } },
      body: { newRole },
    }),
  );
});

/** Share tiers a manager can hand out: viewer, editor, manager (ADMIN). */
const shareRoleSchema = z.enum(["VIEWER", "EDITOR", "ADMIN"]);

const grantFileRoleSchema = z.object({
  fileId: z.string(),
  targetUserId: z.string(),
  role: shareRoleSchema,
  /** Optional time-limited share; must be in the future. */
  expiresAt: z.iso
    .datetime()
    .nullable()
    .optional()
    .refine((v) => v == null || new Date(v).getTime() > Date.now(), {
      message: "Expiry must be in the future",
    }),
});

export const grantFileRole = safeAction(async (payload: z.input<typeof grantFileRoleSchema>) => {
  const { fileId, targetUserId, role, expiresAt } = grantFileRoleSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/permissions", {
      params: { path: { id: fileId } },
      body: { targetUserId, role, expiresAt: expiresAt ?? null },
    }),
  );
});

const revokeFileRoleSchema = z.object({
  fileId: z.string(),
  targetUserId: z.string(),
});

export const revokeFileRole = safeAction(async (payload: z.infer<typeof revokeFileRoleSchema>) => {
  const { fileId, targetUserId } = revokeFileRoleSchema.parse(payload);
  return call(
    api.DELETE("/api/v1/files/{id}/permissions/{userId}", {
      params: { path: { id: fileId, userId: targetUserId } },
    }),
  );
});

const getFilePermissionsSchema = z.object({
  fileId: z.string(),
});

export const getFilePermissions = safeAction(async (payload: z.infer<typeof getFilePermissionsSchema>) => {
  const { fileId } = getFilePermissionsSchema.parse(payload);
  const grants = await call(
    api.GET("/api/v1/files/{id}/permissions", { params: { path: { id: fileId } } }),
  );
  /** Same row shape as the former Prisma include: timestamps as `Date`, absent links as `null`. */
  return grants.map((g) => ({
    id: g.id,
    fileId: g.fileId,
    userId: g.userId,
    role: g.role,
    grantedById: g.grantedById ?? null,
    expiresAt: g.expiresAt ? new Date(g.expiresAt) : null,
    createdAt: new Date(g.createdAt),
    updatedAt: new Date(g.updatedAt),
    user: {
      id: g.user.id,
      name: g.user.name,
      email: g.user.email,
      image: g.user.image ?? null,
      username: g.user.username ?? null,
      role: g.user.role,
    },
    grantedBy: g.grantedBy ?? null,
  }));
});

const leaveShareSchema = z.object({ fileId: z.string().min(1) });

/**
 * Remove a file from "Shared with me": the recipient drops their own grant.
 */
export const leaveShare = safeAction(async (payload: unknown) => {
  const { fileId } = leaveShareSchema.parse(payload);
  return call(api.POST("/api/v1/files/{id}/leave", { params: { path: { id: fileId } } }));
});
