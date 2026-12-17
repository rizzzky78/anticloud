import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { env } from "@/lib/env";
import {
  FILE_PASSWORD_MAX,
  FILE_PASSWORD_MIN,
  FILE_UNLOCK_MAX_AGE,
  fileUnlockCookieName,
  fileUnlockCookieValue,
  filePasswordSchema,
  hashFilePassword,
  verifyFilePassword,
} from "@/lib/file-password";

describe("lib/file-password pure helpers", () => {
  it("allows 4 to 128 character passwords and 12-hour unlocks", () => {
    expect(FILE_PASSWORD_MIN).toBe(4);
    expect(FILE_PASSWORD_MAX).toBe(128);
    expect(FILE_UNLOCK_MAX_AGE).toBe(12 * 60 * 60);
  });

  describe("filePasswordSchema", () => {
    it.each([["abcd"], ["12345678"], ["lowercaseonly"], ["pa ss"], ["日本語パス"], ["🔑🔑🔑🔑"], ["🔑".repeat(128)], ["a".repeat(128)], ["    "]])(
      "accepts %j",
      (pw) => {
        expect(filePasswordSchema.parse(pw)).toBe(pw);
      },
    );

    it.each([[""], ["abc"], ["🔑🔑🔑"], ["a".repeat(129)], ["🔑".repeat(129)]])("rejects %j", (pw) => {
      const r = filePasswordSchema.safeParse(pw);
      expect(r.success).toBe(false);
      expect(r.error?.issues[0].message).toBe("Password must be 4-128 characters");
    });

    it("counts code points, not UTF-16 units (4 emoji are 8 units)", () => {
      expect("🔑🔑🔑🔑🔑".length).toBe(10);
      expect(filePasswordSchema.safeParse("🔑🔑🔑🔑🔑").success).toBe(true);
    });

    it.each([[null], [1234], [undefined], [{}]])("rejects non-string %j", (pw) => {
      expect(filePasswordSchema.safeParse(pw).success).toBe(false);
    });
  });

  describe("unlock cookie", () => {
    it("names the cookie per file", () => {
      expect(fileUnlockCookieName("f1")).toBe("ac_file_f1");
    });

    it("is an HMAC over file id and password hash", () => {
      const value = fileUnlockCookieValue({ id: "f1", accessPasswordHash: "scrypt:a:b" });
      expect(value).toBe(
        createHmac("sha256", env.BETTER_AUTH_SECRET).update("file-unlock:f1:scrypt:a:b").digest("base64url"),
      );
    });

    it("changes when the password changes or is cleared", () => {
      const a = fileUnlockCookieValue({ id: "f1", accessPasswordHash: "scrypt:a:b" });
      expect(fileUnlockCookieValue({ id: "f1", accessPasswordHash: "scrypt:c:d" })).not.toBe(a);
      expect(fileUnlockCookieValue({ id: "f1", accessPasswordHash: null })).not.toBe(a);
      expect(fileUnlockCookieValue({ id: "f2", accessPasswordHash: "scrypt:a:b" })).not.toBe(a);
    });
  });

  it("re-exports the scrypt share-link hashing helpers", async () => {
    const stored = await hashFilePassword("1234");
    await expect(verifyFilePassword("1234", stored)).resolves.toBe(true);
    await expect(verifyFilePassword("4321", stored)).resolves.toBe(false);
  });
});
