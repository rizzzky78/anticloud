"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import type { components } from "@/lib/api/schema";
import { SEARCH_MAX_LENGTH } from "@/lib/list-query";
import { safeAction } from "@/lib/result";

/**
 * Groups, membership and file-to-group sharing, thin wrappers over the Rust API
 * (RUST_MIGRATION.md R7.2, R12.2). Zod is a first pass for the UX message only; Rust
 * re-validates, applies the admin / group-manager rules, notifies and audits, and its error
 * is returned as it is.
 */

export interface GroupSummary {
  id: string;
  name: string;
  description: string | null;
  memberCount: number;
  isMember: boolean;
  isManager: boolean;
}

export interface GroupMemberItem {
  userId: string;
  name: string;
  username: string | null;
  email: string;
  image: string | null;
  isManager: boolean;
  joinedAt: string;
}

export interface GroupDetail extends GroupSummary {
  members: GroupMemberItem[];
  canManage: boolean;
}

export interface FileGroupGrant {
  id: string;
  groupId: string;
  groupName: string;
  memberCount: number;
  role: string;
  expiresAt: string | null;
  grantedBy: string | null;
}

/** Rust's optional fields come back as `undefined`; the exported shapes use `null`. */
function summary(g: components["schemas"]["GroupSummary"]): GroupSummary {
  return {
    id: g.id,
    name: g.name,
    description: g.description ?? null,
    memberCount: g.memberCount,
    isMember: g.isMember,
    isManager: g.isManager,
  };
}

const groupNameSchema = z
  .string()
  .trim()
  .min(2, "Group name must be at least 2 characters")
  .max(64, "Group name must be at most 64 characters");

const groupIdSchema = z.object({ groupId: z.string().min(1) });

const listQuerySchema = z.object({ q: z.string().max(SEARCH_MAX_LENGTH).optional() });

/** First page of groups for the groups page, alphabetical, optionally filtered by name. */
export const getGroupsPage = safeAction(
  async (payload: unknown = {}): Promise<{ groups: GroupSummary[]; nextCursor: string | null }> => {
    const { q } = listQuerySchema.parse(payload);
    const page = await call(api.GET("/api/v1/groups", { params: { query: { q } } }));
    return { groups: page.groups.map(summary), nextCursor: page.nextCursor ?? null };
  },
);

/** Every group, alphabetical, for the sharing pickers: follows the cursor to the end. */
export const listGroups = safeAction(async (): Promise<GroupSummary[]> => {
  const groups: GroupSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await call(api.GET("/api/v1/groups", { params: { query: { cursor, limit: 100 } } }));
    groups.push(...page.groups.map(summary));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return groups;
});

/** One group with its member list. */
export const getGroup = safeAction(async (payload: unknown): Promise<GroupDetail> => {
  const { groupId } = groupIdSchema.parse(payload);
  const group = await call(api.GET("/api/v1/groups/{id}", { params: { path: { id: groupId } } }));
  return {
    ...summary(group),
    canManage: group.canManage,
    members: group.members.map((m) => ({
      userId: m.userId,
      name: m.name,
      username: m.username ?? null,
      email: m.email,
      image: m.image ?? null,
      isManager: m.isManager,
      joinedAt: m.joinedAt,
    })),
  };
});

const createGroupSchema = z.object({
  name: groupNameSchema,
  description: z.string().trim().max(280).optional().transform((v) => v || null),
});

export const createGroup = safeAction(async (payload: unknown) => {
  const { name, description } = createGroupSchema.parse(payload);
  return call(api.POST("/api/v1/groups", { body: { name, description } }));
});

const updateGroupSchema = createGroupSchema.extend({ groupId: z.string().min(1) });

export const updateGroup = safeAction(async (payload: unknown) => {
  const { groupId, name, description } = updateGroupSchema.parse(payload);
  return call(
    api.PATCH("/api/v1/groups/{id}", {
      params: { path: { id: groupId } },
      body: { name, description },
    }),
  );
});

export const deleteGroup = safeAction(async (payload: unknown) => {
  const { groupId } = groupIdSchema.parse(payload);
  return call(api.DELETE("/api/v1/groups/{id}", { params: { path: { id: groupId } } }));
});

const memberSchema = z.object({ groupId: z.string().min(1), userId: z.string().min(1) });

export const addGroupMember = safeAction(async (payload: unknown) => {
  const { groupId, userId } = memberSchema.parse(payload);
  return call(
    api.POST("/api/v1/groups/{id}/members", {
      params: { path: { id: groupId } },
      body: { userId },
    }),
  );
});

/** Members may always leave; removing someone else needs manage rights (checked by Rust). */
export const removeGroupMember = safeAction(async (payload: unknown) => {
  const { groupId, userId } = memberSchema.parse(payload);
  return call(
    api.DELETE("/api/v1/groups/{id}/members/{userId}", {
      params: { path: { id: groupId, userId } },
    }),
  );
});

export const setGroupManager = safeAction(async (payload: unknown) => {
  const { groupId, userId, isManager } = memberSchema
    .extend({ isManager: z.boolean() })
    .parse(payload);
  return call(
    api.PUT("/api/v1/groups/{id}/members/{userId}/manager", {
      params: { path: { id: groupId, userId } },
      body: { isManager },
    }),
  );
});

const shareRoleSchema = z.enum(["VIEWER", "EDITOR", "ADMIN"]);

const grantGroupSchema = z.object({
  fileId: z.string().min(1),
  groupId: z.string().min(1),
  role: shareRoleSchema,
  expiresAt: z.iso
    .datetime()
    .nullable()
    .optional()
    .refine((v) => v == null || new Date(v).getTime() > Date.now(), {
      message: "Expiry must be in the future",
    }),
});

const fileIdSchema = z.object({ fileId: z.string().min(1) });

/** Group shares of a file (anyone who can read the file). */
export const getFileGroupPermissions = safeAction(async (payload: unknown): Promise<FileGroupGrant[]> => {
  const { fileId } = fileIdSchema.parse(payload);
  const grants = await call(
    api.GET("/api/v1/files/{id}/group-permissions", { params: { path: { id: fileId } } }),
  );
  return grants.map((g) => ({
    id: g.id,
    groupId: g.groupId,
    groupName: g.groupName,
    memberCount: g.memberCount,
    role: g.role,
    expiresAt: g.expiresAt ?? null,
    grantedBy: g.grantedBy ?? null,
  }));
});

/** Share a file with a group, or change the group's level. */
export const grantGroupRole = safeAction(async (payload: unknown) => {
  const { fileId, groupId, role, expiresAt } = grantGroupSchema.parse(payload);
  return call(
    api.POST("/api/v1/files/{id}/group-permissions", {
      params: { path: { id: fileId } },
      body: { groupId, role, expiresAt: expiresAt ?? null },
    }),
  );
});

/** Stop sharing a file with a group. */
export const revokeGroupRole = safeAction(async (payload: unknown) => {
  const { fileId, groupId } = fileIdSchema.extend({ groupId: z.string().min(1) }).parse(payload);
  return call(
    api.DELETE("/api/v1/files/{id}/group-permissions/{groupId}", {
      params: { path: { id: fileId, groupId } },
    }),
  );
});
