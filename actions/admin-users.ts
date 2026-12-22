"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import { safeAction } from "@/lib/result";

/**
 * Account lifecycle for administrators (plan/phase-22), thin wrappers over the Rust API
 * (RUST_MIGRATION.md R8.1, R12.2). Admins manage non-superadmin accounts; only superadmins can
 * act on superadmins; nobody can disable or delete their own account. Rust enforces all of it,
 * hashes passwords and revokes sessions through the auth bridge, and audits. Zod is a first pass
 * for the UX message only; Rust's error is returned as it is.
 */

const MIN_PASSWORD = PASSWORD_MIN_LENGTH;
const passwordSchema = z
  .string()
  .min(MIN_PASSWORD, `Password must be at least ${MIN_PASSWORD} characters`)
  .max(PASSWORD_MAX_LENGTH);

const createSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(100),
  email: z.email("Enter a valid email").max(254).transform((v) => v.toLowerCase()),
  username: z
    .string()
    .trim()
    .max(30)
    .optional()
    .transform((v) => (v ? v.toLowerCase() : undefined))
    .refine((v) => v === undefined || /^[a-z0-9_.]{3,30}$/.test(v), {
      message: "Username: 3–30 letters, numbers, dots or underscores",
    }),
  password: passwordSchema,
  role: z.enum(["SUPERADMIN", "ADMIN", "VIEWER", "GUEST"]).default("VIEWER"),
});

/**
 * Create an account with an initial password (there is no email delivery on
 * the intranet; the admin hands the password over and the user changes it).
 */
export const createUserAccount = safeAction(async (payload: unknown) => {
  const input = createSchema.parse(payload);
  return call(
    api.POST("/api/v1/admin/users", {
      body: {
        name: input.name,
        email: input.email,
        username: input.username ?? null,
        password: input.password,
        role: input.role,
      },
    }),
  );
});

const disableSchema = z.object({
  userId: z.string().min(1),
  disabled: z.boolean(),
  reason: z.string().trim().max(280).optional(),
});

/** Disable (sign out everywhere, block sign-in) or re-enable an account. */
export const setUserDisabled = safeAction(async (payload: unknown) => {
  const { userId, disabled, reason } = disableSchema.parse(payload);
  return call(
    api.PUT("/api/v1/admin/users/{id}/disabled", {
      params: { path: { id: userId } },
      body: { disabled, reason: reason ?? null },
    }),
  );
});

const userIdSchema = z.object({ userId: z.string().min(1) });

/**
 * Sign a user out of every device. Rust also accepts an id whose account was already deleted,
 * which finishes a delete whose session revocation failed.
 */
export const signOutUserEverywhere = safeAction(async (payload: unknown) => {
  const { userId } = userIdSchema.parse(payload);
  return call(
    api.POST("/api/v1/admin/users/{id}/sign-out", { params: { path: { id: userId } } }),
  );
});

const resetSchema = z.object({
  userId: z.string().min(1),
  password: passwordSchema,
});

/** Set a new password for a user (and sign them out everywhere). */
export const resetUserPassword = safeAction(async (payload: unknown) => {
  const { userId, password } = resetSchema.parse(payload);
  return call(
    api.POST("/api/v1/admin/users/{id}/password", {
      params: { path: { id: userId } },
      body: { password },
    }),
  );
});

const deleteSchema = z.object({
  userId: z.string().min(1),
  /**
   * Hand files and folders to this user; null leaves them unowned (kept per
   * their visibility, manageable by admins).
   */
  transferToUserId: z.string().min(1).nullable(),
});

/** Delete an account, optionally transferring its files and folders first. */
export const deleteUserAccount = safeAction(async (payload: unknown) => {
  const { userId, transferToUserId } = deleteSchema.parse(payload);
  /** Rust takes the recipient as a query parameter; absent means "leave unowned". */
  const query = transferToUserId ? { transferToUserId } : {};
  return call(
    api.DELETE("/api/v1/admin/users/{id}", {
      params: { path: { id: userId }, query },
    }),
  );
});
