import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import type { File } from "@prisma/client";
import { env } from "@/lib/env";
import { hasMinimumLevel, type AccessLevel } from "@/lib/permissions";
import { FILE_PASSWORD_MAX, FILE_PASSWORD_MIN } from "@/lib/password-policy";

/**
 * Optional per-file access password, set by the uploader.
 *
 * Anyone below manage level (ADMIN) must unlock it before the content is
 * served. Unlocking sets an HMAC cookie over the file id + password hash, so
 * changing or clearing the password invalidates every outstanding unlock.
 * Hashing reuses the share-link scrypt helpers.
 */
export {
  hashSharePassword as hashFilePassword,
  verifySharePassword as verifyFilePassword,
} from "@/lib/share-links";

export { FILE_PASSWORD_MIN, FILE_PASSWORD_MAX };
export const FILE_UNLOCK_MAX_AGE = 12 * 60 * 60; // 12 hours

/** 4–128 characters (Unicode code points), any characters allowed. */
export const filePasswordSchema = z
  .string()
  .refine(
    (v) => {
      const len = Array.from(v).length;
      return len >= FILE_PASSWORD_MIN && len <= FILE_PASSWORD_MAX;
    },
    { message: `Password must be ${FILE_PASSWORD_MIN}-${FILE_PASSWORD_MAX} characters` },
  );

type LockableFile = Pick<File, "id" | "accessPasswordHash">;

export function fileUnlockCookieName(fileId: string): string {
  return `ac_file_${fileId}`;
}

export function fileUnlockCookieValue(file: LockableFile): string {
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(`file-unlock:${file.id}:${file.accessPasswordHash ?? ""}`)
    .digest("base64url");
}

/**
 * True when the caller (already resolved to `level`) must still enter the
 * file's password before its content may be served.
 */
export async function isFileLocked(file: LockableFile, level: AccessLevel): Promise<boolean> {
  if (!file.accessPasswordHash || hasMinimumLevel(level, "ADMIN")) return false;
  const cookieValue = (await cookies()).get(fileUnlockCookieName(file.id))?.value;
  if (!cookieValue) return true;
  const expected = Buffer.from(fileUnlockCookieValue(file));
  const actual = Buffer.from(cookieValue);
  return !(actual.length === expected.length && timingSafeEqual(actual, expected));
}
