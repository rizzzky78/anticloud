import { beforeAll, describe, expect, it } from "vitest";
import { setFilePassword, unlockFile } from "@/actions/file-config";
import { grantFileRole } from "@/actions/roles";
import { db } from "@/lib/db";
import {
  FILE_PASSWORD_MAX,
  FILE_PASSWORD_MIN,
  filePasswordSchema,
  fileUnlockCookieName,
  fileUnlockCookieValue,
  isFileLocked,
} from "@/lib/file-password";
import {
  actAs,
  actAsAnonymous,
  createUser,
  expectErr,
  expectOk,
  getRequestState,
  uploadFile,
  type TestUser,
} from "../../../helpers";
import { auditRows, fromIp } from "../../../helpers/sharing-helpers";

let owner: TestUser;
let viewer: TestUser;
let superadmin: TestUser;

beforeAll(async () => {
  [owner, viewer, superadmin] = await Promise.all([
    createUser(),
    createUser(),
    createUser({ role: "SUPERADMIN" }),
  ]);
});

async function lockedFile(password = "pa55", visibility: "PUBLIC" | "PRIVATE" = "PUBLIC") {
  actAs(owner);
  const file = await uploadFile({ visibility });
  expectOk(await setFilePassword({ fileId: file.id, password }));
  return db.file.findUniqueOrThrow({ where: { id: file.id } });
}

describe("filePasswordSchema", () => {
  it("accepts 4-128 code points, emoji counted once", () => {
    expect([FILE_PASSWORD_MIN, FILE_PASSWORD_MAX]).toEqual([4, 128]);
    expect(filePasswordSchema.safeParse("abcd").success).toBe(true);
    expect(filePasswordSchema.safeParse("abcdefgh").success).toBe(true);
    expect(filePasswordSchema.safeParse("🔒🔒🔒🔒").success).toBe(true);
    expect(filePasswordSchema.safeParse("abc").success).toBe(false);
    expect(filePasswordSchema.safeParse("abcdefghi").success).toBe(true);
    expect(filePasswordSchema.safeParse("a".repeat(129)).success).toBe(false);
  });
});

describe("setFilePassword", () => {
  it("requires a session, manage access and a valid password", async () => {
    actAs(owner);
    const file = await uploadFile({ visibility: "PUBLIC" });

    actAsAnonymous();
    expectErr(await setFilePassword({ fileId: file.id, password: "1234" }), "UNAUTHORIZED");
    actAs(viewer);
    expectErr(await setFilePassword({ fileId: file.id, password: "1234" }), "FORBIDDEN");
    actAs(owner);
    expectErr(await setFilePassword({ fileId: file.id, password: "12" }), "BAD_REQUEST", /4-128 characters/);
    expectErr(await setFilePassword({ fileId: "missing", password: "1234" }), "NOT_FOUND");

    expect(expectOk(await setFilePassword({ fileId: file.id, password: "1234" }))).toEqual({ fileId: file.id, hasPassword: true });
    const row = await db.file.findUniqueOrThrow({ where: { id: file.id } });
    expect(row.accessPasswordHash).toMatch(/^scrypt:/);
    expect((await auditRows("file.password_set", file.id))).toHaveLength(1);

    expect(expectOk(await setFilePassword({ fileId: file.id, password: null }))).toEqual({ fileId: file.id, hasPassword: false });
    expect((await db.file.findUniqueOrThrow({ where: { id: file.id } })).accessPasswordHash).toBeNull();
    expect((await auditRows("file.password_clear", file.id))).toHaveLength(1);
  });
});

describe("isFileLocked", () => {
  it("never locks files without a password or callers with manage access", async () => {
    actAs(owner);
    const open = await uploadFile({ visibility: "PUBLIC" });
    const row = await db.file.findUniqueOrThrow({ where: { id: open.id } });
    actAsAnonymous();
    expect(await isFileLocked(row, "GUEST")).toBe(false);

    const locked = await lockedFile();
    actAsAnonymous();
    expect(await isFileLocked(locked, "GUEST")).toBe(true);
    expect(await isFileLocked(locked, "VIEWER")).toBe(true);
    expect(await isFileLocked(locked, "EDITOR")).toBe(true);
    expect(await isFileLocked(locked, "ADMIN")).toBe(false);
    expect(await isFileLocked(locked, "SUPERADMIN")).toBe(false);
  });

  it("accepts only a cookie bound to the current password hash", async () => {
    const locked = await lockedFile();
    actAsAnonymous();
    const jar = getRequestState().cookies;
    jar.set(fileUnlockCookieName(locked.id), fileUnlockCookieValue(locked));
    expect(await isFileLocked(locked, "GUEST")).toBe(false);

    jar.set(fileUnlockCookieName(locked.id), "forged");
    expect(await isFileLocked(locked, "GUEST")).toBe(true);
    jar.set(fileUnlockCookieName(locked.id), fileUnlockCookieValue({ id: locked.id, accessPasswordHash: "other" }));
    expect(await isFileLocked(locked, "GUEST")).toBe(true);
  });
});

describe("unlockFile", () => {
  it("unlocks a public file for an anonymous visitor and sets the cookie", async () => {
    const locked = await lockedFile("open1");
    actAsAnonymous();
    expect(expectOk(await unlockFile({ fileId: locked.id, password: "open1" }))).toEqual({ ok: true });
    expect(getRequestState().cookies.get(fileUnlockCookieName(locked.id))).toBe(fileUnlockCookieValue(locked));
    expect(await isFileLocked(locked, "GUEST")).toBe(false);
  });

  it("rejects a wrong password with an audit entry", async () => {
    const locked = await lockedFile("right");
    actAs(viewer);
    expect(expectOk(await unlockFile({ fileId: locked.id, password: "wrong" }))).toEqual({ ok: false, message: "Incorrect password." });
    expect(getRequestState().cookies.has(fileUnlockCookieName(locked.id))).toBe(false);
    const audits = await auditRows("file.unlock_failed", locked.id);
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(viewer.id);
  });

  it("says unavailable for files the caller cannot read, missing, deleted or unlocked files", async () => {
    const privateLocked = await lockedFile("hush", "PRIVATE");
    actAs(viewer);
    const unavailable = { ok: false, message: "This file is not available." };
    expect(expectOk(await unlockFile({ fileId: privateLocked.id, password: "hush" }))).toEqual(unavailable);
    expect(expectOk(await unlockFile({ fileId: "nope", password: "hush" }))).toEqual(unavailable);

    actAs(owner);
    const plain = await uploadFile({ visibility: "PUBLIC" });
    actAs(viewer);
    expect(expectOk(await unlockFile({ fileId: plain.id, password: "anything" }))).toEqual(unavailable);

    const deleted = await lockedFile("gone1");
    await db.file.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    actAs(viewer);
    expect(expectOk(await unlockFile({ fileId: deleted.id, password: "gone1" }))).toEqual(unavailable);
  });

  it("lets grantees unlock private files", async () => {
    const locked = await lockedFile("grant", "PRIVATE");
    actAs(owner);
    expectOk(await grantFileRole({ fileId: locked.id, targetUserId: viewer.id, role: "VIEWER" }));
    actAs(viewer);
    expect(expectOk(await unlockFile({ fileId: locked.id, password: "grant" }))).toEqual({ ok: true });
  });

  it("validates the payload", async () => {
    expectErr(await unlockFile({ fileId: "", password: "x" }), "BAD_REQUEST");
    expectErr(await unlockFile({ fileId: "abc", password: "" }), "BAD_REQUEST");
    expectErr(await unlockFile({ fileId: "abc", password: "x".repeat(65) }), "BAD_REQUEST");
  });

  it("invalidates outstanding unlocks when the password changes", async () => {
    const locked = await lockedFile("first");
    actAsAnonymous();
    expectOk(await unlockFile({ fileId: locked.id, password: "first" }));
    const visitor = new Map(getRequestState().cookies);

    actAs(owner);
    expectOk(await setFilePassword({ fileId: locked.id, password: "second" }));
    const changed = await db.file.findUniqueOrThrow({ where: { id: locked.id } });

    actAsAnonymous();
    getRequestState().cookies = visitor;
    expect(await isFileLocked(changed, "GUEST")).toBe(true);
  });

  it("rate-limits one client to 10 attempts per 5 minutes, even with the right password", async () => {
    const locked = await lockedFile("limit");
    actAsAnonymous();
    fromIp("198.51.100.20");
    for (let i = 0; i < 10; i++) {
      expect(expectOk(await unlockFile({ fileId: locked.id, password: i < 9 ? "nope" : "limit" })).ok).toBe(i === 9);
    }
    expect(expectOk(await unlockFile({ fileId: locked.id, password: "limit" }))).toEqual({
      ok: false,
      message: "Too many attempts. Try again in a few minutes.",
    });
    // Another client is still allowed.
    fromIp("198.51.100.21");
    expect(expectOk(await unlockFile({ fileId: locked.id, password: "limit" }))).toEqual({ ok: true });
  });

  it("throttles a file after 30 wrong passwords across rotating clients", async () => {
    const locked = await lockedFile("rotat");
    actAsAnonymous();
    for (let i = 0; i < 30; i++) {
      fromIp(`203.0.113.${100 + i}`);
      expect(expectOk(await unlockFile({ fileId: locked.id, password: "bad!" })).message).toBe("Incorrect password.");
    }
    fromIp("203.0.113.250");
    expect(expectOk(await unlockFile({ fileId: locked.id, password: "rotat" }))).toEqual({
      ok: false,
      message: "Too many attempts. Try again in a few minutes.",
    });
    expect(await auditRows("file.unlock_failed", locked.id)).toHaveLength(30);
  });

  it("does not need unlocking for owners and superadmins", async () => {
    const locked = await lockedFile();
    actAs(superadmin);
    expect(await isFileLocked(locked, "SUPERADMIN")).toBe(false);
  });
});
