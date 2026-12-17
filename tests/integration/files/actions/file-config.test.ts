import { describe, expect, it } from "vitest";
import {
  bulkSoftDeleteFiles,
  deleteFilePermanently,
  generatePermanentToken,
  recoverFile,
  restoreFile,
  revokePermanentToken,
  setFilePassword,
  setMentionRestricted,
  setReadOnly,
  setTTL,
  softDeleteFile,
  unlockFile,
} from "@/actions/file-config";
import { db } from "@/lib/db";
import { getFileMeta } from "@/lib/file-meta";
import { fileUnlockCookieName, verifyFilePassword } from "@/lib/file-password";
import { getCachedAccess } from "@/lib/permissions";
import { redis, redisKey, NS } from "@/lib/redis";
import { TRASH_RETENTION_MS } from "@/lib/maintenance";
import {
  actAs,
  actAsAnonymous,
  createUser,
  expectErr,
  expectOk,
  getRequestState,
  setHeader,
  uploadFile,
} from "../../../helpers";
import { auditCount, fileRow, grantFile, objectExists } from "../../../helpers/files-core";

const metaCached = async (id: string) => (await redis.exists(redisKey(NS.filemeta, id))) === 1;


// The first trusted secondary origin from .env.test (e.g. http://127.0.0.1:<port>).
const TRUSTED_ORIGIN = process.env.TRUSTED_ORIGINS!.split(",")[0].trim();
describe("actions/file-config", () => {
  it("every mutating action rejects anonymous callers", async () => {
    actAsAnonymous();
    const p = { fileId: "x" };
    expectErr(await setTTL({ ...p, expiresAt: null }), "UNAUTHORIZED");
    expectErr(await softDeleteFile(p), "UNAUTHORIZED");
    expectErr(await bulkSoftDeleteFiles({ fileIds: ["x"] }), "UNAUTHORIZED");
    expectErr(await recoverFile(p), "UNAUTHORIZED");
    expectErr(await restoreFile(p), "UNAUTHORIZED");
    expectErr(await generatePermanentToken(p), "UNAUTHORIZED");
    expectErr(await revokePermanentToken(p), "UNAUTHORIZED");
    expectErr(await setReadOnly({ ...p, isReadOnly: true }), "UNAUTHORIZED");
    expectErr(await setMentionRestricted({ ...p, isMentionRestricted: true }), "UNAUTHORIZED");
    expectErr(await deleteFilePermanently(p), "UNAUTHORIZED");
    expectErr(await setFilePassword({ ...p, password: null }), "UNAUTHORIZED");
  });

  describe("setTTL", () => {
    it("sets and clears an expiry, busting the meta cache; not blocked by read-only", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      await db.file.update({ where: { id }, data: { isReadOnly: true } });
      await getFileMeta(id);
      const at = new Date(Date.now() + 86_400_000).toISOString();
      expect(expectOk(await setTTL({ fileId: id, expiresAt: at }))).toEqual({ fileId: id });
      expect((await fileRow(id)).expiresAt?.toISOString()).toBe(at);
      expect(await metaCached(id)).toBe(false);
      expectOk(await setTTL({ fileId: id, expiresAt: null }));
      expect((await fileRow(id)).expiresAt).toBeNull();
      expect(await auditCount("file.set_ttl", id)).toBe(2);
    });

    it("validates the datetime and requires manage access", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      expectErr(await setTTL({ fileId: id, expiresAt: "soon" }), "BAD_REQUEST");
      expectErr(await setTTL({ fileId: id }), "BAD_REQUEST");
      await grantFile(id, viewer.id, "VIEWER");
      actAs(viewer);
      expectErr(await setTTL({ fileId: id, expiresAt: null }), "FORBIDDEN");
      expectErr(await setTTL({ fileId: "missing", expiresAt: null }), "NOT_FOUND");
    });
  });

  describe("softDeleteFile / restoreFile / recoverFile", () => {
    it("soft-deletes into the recycle bin and evicts cached access", async () => {
      const owner = await createUser();
      const reader = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC" });
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBe("VIEWER");
      await getFileMeta(id);

      expect(expectOk(await softDeleteFile({ fileId: id }))).toEqual({ fileId: id });
      expect((await fileRow(id)).deletedAt).toBeInstanceOf(Date);
      expect(await metaCached(id)).toBe(false);
      expect(await redis.get(redisKey(NS.perm, "epoch", "f", id))).not.toBeNull();
      expect(await auditCount("file.soft_delete", id)).toBe(1);
      // Already in the bin: no longer found by write paths.
      expectErr(await softDeleteFile({ fileId: id }), "NOT_FOUND");
    });

    it("soft delete honours read-only (SUPERADMIN overrides) and manage access", async () => {
      const owner = await createUser();
      const editor = await createUser();
      const sa = await createUser({ role: "SUPERADMIN" });
      actAs(owner);
      const { id } = await uploadFile();
      await grantFile(id, editor.id, "EDITOR");
      actAs(editor);
      expectErr(await softDeleteFile({ fileId: id }), "FORBIDDEN");
      actAs(owner);
      await db.file.update({ where: { id }, data: { isReadOnly: true } });
      expectErr(await softDeleteFile({ fileId: id }), "READ_ONLY");
      actAs(sa);
      expectOk(await softDeleteFile({ fileId: id }));
    });

    it("restoreFile brings back an owned file, clears an elapsed TTL, and is idempotent on live files", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      expect(expectOk(await restoreFile({ fileId: id }))).toEqual({ fileId: id }); // live: no-op
      await db.file.update({
        where: { id },
        data: { deletedAt: new Date(), expiresAt: new Date(Date.now() - 1000) },
      });
      expectOk(await restoreFile({ fileId: id }));
      const row = await fileRow(id);
      expect(row.deletedAt).toBeNull();
      expect(row.expiresAt).toBeNull();
      expect(await auditCount("file.restore", id)).toBe(1);
    });

    it("restoreFile keeps a future TTL, refuses after 30 days, and needs manage access", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      actAs(owner);
      const future = new Date(Date.now() + 86_400_000);
      const keep = await uploadFile({ expiresAt: future });
      await db.file.update({ where: { id: keep.id }, data: { deletedAt: new Date() } });
      expectOk(await restoreFile({ fileId: keep.id }));
      expect((await fileRow(keep.id)).expiresAt?.toISOString()).toBe(future.toISOString());

      const old = await uploadFile();
      await db.file.update({ where: { id: old.id }, data: { deletedAt: new Date(Date.now() - TRASH_RETENTION_MS - 1000) } });
      expectErr(await restoreFile({ fileId: old.id }), "BAD_REQUEST", /Recovery window has expired/);

      const shared = await uploadFile();
      await grantFile(shared.id, viewer.id, "VIEWER");
      await db.file.update({ where: { id: shared.id }, data: { deletedAt: new Date() } });
      actAs(viewer);
      expectErr(await restoreFile({ fileId: shared.id }), "FORBIDDEN");
      expectErr(await restoreFile({ fileId: "missing" }), "NOT_FOUND");
    });

    it("recoverFile is SUPERADMIN-only and unscoped", async () => {
      const owner = await createUser();
      const admin = await createUser({ role: "ADMIN" });
      const sa = await createUser({ role: "SUPERADMIN" });
      actAs(owner);
      const { id } = await uploadFile();
      await db.file.update({ where: { id }, data: { deletedAt: new Date(), expiresAt: new Date(Date.now() - 5) } });
      expectErr(await recoverFile({ fileId: id }), "FORBIDDEN");
      actAs(admin);
      expectErr(await recoverFile({ fileId: id }), "FORBIDDEN");

      actAs(sa);
      expectErr(await recoverFile({ fileId: "" }), "BAD_REQUEST");
      expectErr(await recoverFile({ fileId: "missing" }), "NOT_FOUND");
      expect(expectOk(await recoverFile({ fileId: id }))).toEqual({ fileId: id });
      expect(await fileRow(id)).toMatchObject({ deletedAt: null, expiresAt: null });
      expectOk(await recoverFile({ fileId: id })); // idempotent
      expect(await auditCount("file.recover", id)).toBe(1);

      await db.file.update({ where: { id }, data: { deletedAt: new Date(Date.now() - TRASH_RETENTION_MS - 1000) } });
      expectErr(await recoverFile({ fileId: id }), "BAD_REQUEST", /Recovery window has expired/);
    });
  });

  describe("bulkSoftDeleteFiles", () => {
    it("deletes what it may and reports per-file failures without aborting", async () => {
      const owner = await createUser();
      const other = await createUser();
      actAs(other);
      const foreign = await uploadFile();
      actAs(owner);
      const a = await uploadFile();
      const b = await uploadFile();
      const ro = await uploadFile();
      await db.file.update({ where: { id: ro.id }, data: { isReadOnly: true } });

      const res = expectOk(await bulkSoftDeleteFiles({ fileIds: [a.id, b.id, a.id, ro.id, foreign.id, "missing"] }));
      expect(res.deleted).toEqual([a.id, b.id]);
      expect(res.failed).toEqual([
        { fileId: ro.id, reason: "This file is read-only" },
        { fileId: foreign.id, reason: "You do not have access to this resource" },
        { fileId: "missing", reason: "File not found" },
      ]);
      expect((await fileRow(a.id)).deletedAt).not.toBeNull();
      expect((await fileRow(ro.id)).deletedAt).toBeNull();
      expect((await fileRow(foreign.id)).deletedAt).toBeNull();
    });

    it("validates 1-200 ids", async () => {
      const owner = await createUser();
      actAs(owner);
      expectErr(await bulkSoftDeleteFiles({ fileIds: [] }), "BAD_REQUEST");
      expectErr(await bulkSoftDeleteFiles({ fileIds: Array.from({ length: 201 }, (_, i) => `f${i}`) }), "BAD_REQUEST");
      expectErr(await bulkSoftDeleteFiles({ fileIds: [""] }), "BAD_REQUEST");
    });
  });

  describe("permanent URL tokens", () => {
    it("generates a 192-bit token URL on the request origin, rotates and revokes it", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      const first = expectOk(await generatePermanentToken({ fileId: id }));
      expect(first.token).toMatch(/^[A-Za-z0-9_-]{32}$/);
      expect(first.url).toBe(`${process.env.APP_URL}/api/files/p/${first.token}`);
      expect((await fileRow(id)).permanentUrlToken).toBe(first.token);

      const second = expectOk(await generatePermanentToken({ fileId: id }));
      expect(second.token).not.toBe(first.token);

      // A trusted alternate origin is echoed; an unknown Host never is.
      setHeader("host", new URL(TRUSTED_ORIGIN).host);
      expect(expectOk(await generatePermanentToken({ fileId: id })).url.startsWith(`${TRUSTED_ORIGIN}/api/files/p/`)).toBe(true);
      setHeader("host", "evil.example");
      expect(expectOk(await generatePermanentToken({ fileId: id })).url.startsWith(`${process.env.APP_URL}/`)).toBe(true);

      expectOk(await revokePermanentToken({ fileId: id }));
      expect((await fileRow(id)).permanentUrlToken).toBeNull();
      expect(await auditCount("file.generate_token", id)).toBe(4);
      expect(await auditCount("file.revoke_token", id)).toBe(1);
    });

    it("requires manage access", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      await grantFile(id, viewer.id, "EDITOR");
      actAs(viewer);
      expectErr(await generatePermanentToken({ fileId: id }), "FORBIDDEN");
      expectErr(await revokePermanentToken({ fileId: id }), "FORBIDDEN");
    });
  });

  describe("setReadOnly / setMentionRestricted", () => {
    it("toggles read-only (owners can always lift it)", async () => {
      const owner = await createUser();
      const editor = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      expectOk(await setReadOnly({ fileId: id, isReadOnly: true }));
      expect((await fileRow(id)).isReadOnly).toBe(true);
      expectOk(await setReadOnly({ fileId: id, isReadOnly: false }));
      expect((await fileRow(id)).isReadOnly).toBe(false);
      expectErr(await setReadOnly({ fileId: id, isReadOnly: "yes" }), "BAD_REQUEST");
      await grantFile(id, editor.id, "EDITOR");
      actAs(editor);
      expectErr(await setReadOnly({ fileId: id, isReadOnly: true }), "FORBIDDEN");
    });

    it("mention restriction hides a public file from non-mentioned users immediately", async () => {
      const owner = await createUser();
      const reader = await createUser();
      const mentioned = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC" });
      await db.fileMention.create({ data: { fileId: id, mentionedUserId: mentioned.id } });
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBe("VIEWER");

      expectOk(await setMentionRestricted({ fileId: id, isMentionRestricted: true }));
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBeNull();
      expect(await getCachedAccess({ id: mentioned.id, role: "VIEWER" }, id)).toBe("VIEWER");
      expect(await getCachedAccess(null, id)).toBeNull();

      expectOk(await setMentionRestricted({ fileId: id, isMentionRestricted: false }));
      expect(await getCachedAccess({ id: reader.id, role: "VIEWER" }, id)).toBe("VIEWER");
      actAs(reader);
      expectErr(await setMentionRestricted({ fileId: id, isMentionRestricted: true }), "FORBIDDEN");
    });
  });

  describe("deleteFilePermanently", () => {
    it("purges a binned file: row and every object", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      const key = (await fileRow(id)).objectKey;
      expectErr(await deleteFilePermanently({ fileId: id }), "BAD_REQUEST", "Move the file to the recycle bin first");
      expectOk(await softDeleteFile({ fileId: id }));
      expect(expectOk(await deleteFilePermanently({ fileId: id }))).toEqual({ fileId: id });
      expect(await db.file.findUnique({ where: { id } })).toBeNull();
      expect(await objectExists(key)).toBe(false);
      expect(await auditCount("file.hard_delete", id)).toBe(1);
      expectErr(await deleteFilePermanently({ fileId: id }), "NOT_FOUND");
    });

    it("read-only binned files can only be purged by SUPERADMIN; strangers are FORBIDDEN", async () => {
      const owner = await createUser();
      const stranger = await createUser();
      const sa = await createUser({ role: "SUPERADMIN" });
      actAs(owner);
      const { id } = await uploadFile();
      await db.file.update({ where: { id }, data: { isReadOnly: true, deletedAt: new Date() } });
      expectErr(await deleteFilePermanently({ fileId: id }), "READ_ONLY");
      actAs(stranger);
      expectErr(await deleteFilePermanently({ fileId: id }), "FORBIDDEN");
      actAs(sa);
      expectOk(await deleteFilePermanently({ fileId: id }));
      expect(await db.file.findUnique({ where: { id } })).toBeNull();
    });
  });

  describe("file password", () => {
    it("sets, changes and clears the password; a change invalidates earlier unlocks", async () => {
      const owner = await createUser();
      const reader = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC" });
      expect(expectOk(await setFilePassword({ fileId: id, password: "abcd" }))).toEqual({ fileId: id, hasPassword: true });
      expect(await verifyFilePassword("abcd", (await fileRow(id)).accessPasswordHash!)).toBe(true);
      expect(await auditCount("file.password_set", id)).toBe(1);

      actAs(reader);
      expect(expectOk(await unlockFile({ fileId: id, password: "abcd" }))).toEqual({ ok: true });
      const cookie = getRequestState().cookies.get(fileUnlockCookieName(id));
      expect(cookie).toBeTruthy();
      const { isFileLocked } = await import("@/lib/file-password");
      expect(await isFileLocked(await fileRow(id), "VIEWER")).toBe(false);

      actAs(owner);
      expectOk(await setFilePassword({ fileId: id, password: "wxyz" }));
      actAs(reader);
      getRequestState().cookies.set(fileUnlockCookieName(id), cookie!);
      expect(await isFileLocked(await fileRow(id), "VIEWER")).toBe(true);

      actAs(owner);
      expect(expectOk(await setFilePassword({ fileId: id, password: null }))).toEqual({ fileId: id, hasPassword: false });
      expect((await fileRow(id)).accessPasswordHash).toBeNull();
      expect(await auditCount("file.password_clear", id)).toBe(1);
    });

    it("setting a password makes public Drive copies private", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      const link = await db.driveLink.create({
        data: { fileId: id, userId: owner.id, sharing: "PUBLIC", status: "SYNCED" },
      });
      expectOk(await setFilePassword({ fileId: id, password: "lock" }));
      expect(await db.driveLink.findUniqueOrThrow({ where: { id: link.id } })).toMatchObject({
        sharing: "PRIVATE",
        status: "PENDING",
      });
    });

    it("validates 4-128 characters and manage access", async () => {
      const owner = await createUser();
      const editor = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      expectErr(await setFilePassword({ fileId: id, password: "abc" }), "BAD_REQUEST", /4-128 characters/);
      expectErr(await setFilePassword({ fileId: id, password: "a".repeat(129) }), "BAD_REQUEST");
      expectOk(await setFilePassword({ fileId: id, password: "😀😀😀😀" })); // code points, not UTF-16 units
      await grantFile(id, editor.id, "EDITOR");
      actAs(editor);
      expectErr(await setFilePassword({ fileId: id, password: "abcd" }), "FORBIDDEN");
    });
  });

  describe("unlockFile", () => {
    it("works anonymously on public files and rejects wrong passwords (audited)", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC", password: "right" });
      actAsAnonymous();
      expect(expectOk(await unlockFile({ fileId: id, password: "wrong" }))).toEqual({ ok: false, message: "Incorrect password." });
      expect(await auditCount("file.unlock_failed", id)).toBe(1);
      expect(getRequestState().cookies.has(fileUnlockCookieName(id))).toBe(false);
      expect(expectOk(await unlockFile({ fileId: id, password: "right" }))).toEqual({ ok: true });
      expect(getRequestState().cookies.has(fileUnlockCookieName(id))).toBe(true);
    });

    it("says 'not available' for unreadable, missing, trashed or unprotected files", async () => {
      const owner = await createUser();
      actAs(owner);
      const priv = await uploadFile({ password: "pass" });
      const plain = await uploadFile({ visibility: "PUBLIC" });
      const trashed = await uploadFile({ visibility: "PUBLIC", password: "pass" });
      await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
      actAsAnonymous();
      const na = { ok: false, message: "This file is not available." };
      for (const fileId of [priv.id, plain.id, trashed.id, "missing"]) {
        expect(expectOk(await unlockFile({ fileId, password: "pass" }))).toEqual(na);
      }
      expectErr(await unlockFile({ fileId: "", password: "x" }), "BAD_REQUEST");
      expectErr(await unlockFile({ fileId: "x", password: "" }), "BAD_REQUEST");
    });

    it("rate-limits 10 attempts per file and client IP", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC", password: "right" });
      actAsAnonymous();
      for (let i = 0; i < 10; i++) await unlockFile({ fileId: id, password: `bad${i}` });
      const limited = { ok: false, message: "Too many attempts. Try again in a few minutes." };
      expect(expectOk(await unlockFile({ fileId: id, password: "right" }))).toEqual(limited);
      // Another client address still gets its own budget.
      setHeader("x-client-ip", "198.51.100.7");
      expect(expectOk(await unlockFile({ fileId: id, password: "right" }))).toEqual({ ok: true });
    });

    it("throttles a file after 30 failures across all clients", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC", password: "right" });
      const key = redisKey(NS.ratelimit, `file-unlock-fail:${id}`);
      const now = Date.now();
      const members: (string | number)[] = [];
      for (let i = 0; i < 30; i++) members.push(now, `${now}:f${i}`);
      await redis.zadd(key, ...members);
      actAsAnonymous();
      setHeader("x-client-ip", "192.0.2.99");
      expect(expectOk(await unlockFile({ fileId: id, password: "right" }))).toEqual({
        ok: false,
        message: "Too many attempts. Try again in a few minutes.",
      });
    });
  });
});
