"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import type { components } from "@/lib/api/schema";
import { safeAction } from "@/lib/result";

/**
 * User directory and quota actions, thin wrappers over the Rust API (RUST_MIGRATION.md R8.2,
 * R12.2). Zod is a first pass for the UX message only; Rust re-validates and its error is
 * returned as it is.
 */

type UserHit = components["schemas"]["UserHit"];
type Role = components["schemas"]["Role"];

/**
 * A search hit. Phase 11.4 data minimisation: Rust no longer sends `email` or `role`, so they
 * stay optional and absent (callers fall back to them only for display).
 */
export type UserSearchHit = UserHit & { email?: string; role?: Role };

/**
 * Search users by name, email, or username.
 * Primarily used by the Mentions Manager and Sharing controls.
 */
export const searchUsers = safeAction(async (query: string): Promise<UserSearchHit[]> => {
  const q = z.string().max(200).parse(query);
  return call(api.GET("/api/v1/users/search", { params: { query: { q } } }));
});

/**
 * List all users. Admin or Superadmin only.
 */
export const getUsers = safeAction(async () => {
  const users = await call(api.GET("/api/v1/admin/users"));
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    image: u.image ?? null,
    username: u.username ?? null,
    role: u.role,
    createdAt: new Date(u.createdAt),
    disabledAt: u.disabledAt ?? null,
    disabledReason: u.disabledReason ?? null,
    twoFactorEnabled: u.twoFactorEnabled,
    storageUsed: u.storageUsed,
    /** Raw setting: null = deployment default, "0" = unlimited. */
    storageQuotaSetting: u.storageQuotaSetting ?? null,
    storageQuotaEffective: u.storageQuotaEffective ?? null,
  }));
});

const setQuotaSchema = z.object({
  userId: z.string().min(1),
  /** null → use the deployment default; 0 → unlimited; otherwise MiB. */
  quotaMb: z.number().int().min(0).max(100_000_000).nullable(),
});

/** Set a user's storage quota. Admin or Superadmin only. */
export const setUserQuota = safeAction(async (payload: unknown) => {
  const { userId, quotaMb } = setQuotaSchema.parse(payload);
  return call(
    api.PUT("/api/v1/admin/users/{id}/quota", {
      params: { path: { id: userId } },
      body: { quotaMb },
    }),
  );
});
