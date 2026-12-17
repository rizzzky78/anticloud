import { describe, expect, it } from "vitest";
import { POST as upload } from "@/app/api/files/upload/route";
import { db } from "@/lib/db";
import { redis, redisKey, NS } from "@/lib/redis";
import { verifyFilePassword } from "@/lib/file-password";
import { getStorageUsage } from "@/lib/quota";
import {
  actAs,
  actAsAnonymous,
  callRoute,
  createUser,
  readJson,
  uploadFile,
  uploadFileRaw,
} from "../../../helpers";
import { auditCount, fileRow, grantFile, makePng, objectExists, pdfBytes, readObject, sha256 } from "../../../helpers/files-core";

type ApiErr = { code: string; message: string };

function rawUpload(headers: Record<string, string>, body?: BodyInit) {
  return callRoute(upload, { method: "POST", path: "/api/files/upload", headers, body });
}

describe("POST /api/files/upload", () => {
  it("rejects anonymous callers with 401", async () => {
    actAsAnonymous();
    const res = await uploadFileRaw();
    expect(res.status).toBe(401);
    expect(await readJson(res)).toEqual({ code: "UNAUTHORIZED", message: "Authentication required" });
    expect(await db.file.count()).toBe(0);
  });

  it("stores the bytes, creates the row and returns id + sha256 (201)", async () => {
    const owner = await createUser();
    actAs(owner);
    const content = `real bytes ${Math.random()}`;
    const res = await uploadFileRaw({ name: "Ünïcode name.txt", content, folderPath: "//docs/./2024/", visibility: "PUBLIC" });
    expect(res.status).toBe(201);
    const body = await readJson<{ id: string; sha256: string; duplicates: unknown[] }>(res);
    expect(body).toEqual({ id: expect.any(String), sha256: sha256(content), duplicates: [] });

    const row = await fileRow(body.id);
    expect(row).toMatchObject({
      ownerId: owner.id,
      contentUploadedById: owner.id,
      displayName: "Ünïcode name.txt",
      folderPath: "/docs/2024",
      visibility: "PUBLIC",
      mimeType: "text/plain",
      size: BigInt(Buffer.byteLength(content)),
      sha256: sha256(content),
      version: 1,
      accessPasswordHash: null,
      expiresAt: null,
    });
    expect(row.objectKey).toMatch(new RegExp(`^files/\\d{4}/\\d{2}/\\d{2}/${body.id}$`));
    expect((await readObject(row.objectKey)).toString()).toBe(content);

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.upload", targetId: body.id } });
    expect(audit).toMatchObject({ actorId: owner.id, targetType: "file", ip: "203.0.113.10" });
    expect(audit.metadata).toMatchObject({ displayName: "Ünïcode name.txt", visibility: "PUBLIC", passwordProtected: false });
  });

  it("defaults folder to / and visibility to PRIVATE, and strips MIME parameters", async () => {
    const owner = await createUser();
    actAs(owner);
    const res = await rawUpload(
      { "content-type": "Text/Plain; charset=UTF-8", "content-length": "3", "x-display-name": "plain.txt" },
      Buffer.from("abc"),
    );
    expect(res.status).toBe(201);
    const { id } = await readJson<{ id: string }>(res);
    expect(await fileRow(id)).toMatchObject({ folderPath: "/", visibility: "PRIVATE", mimeType: "text/plain" });
  });

  it("busts the uploader's usage cache and bumps the search epoch", async () => {
    const owner = await createUser();
    actAs(owner);
    await getStorageUsage(owner.id);
    const epoch = Number((await redis.get("search:epoch")) ?? 0);
    await uploadFile({ content: "12345" });
    expect(await redis.exists(redisKey(NS.usage, owner.id))).toBe(0);
    expect(Number(await redis.get("search:epoch"))).toBeGreaterThan(epoch);
    expect((await getStorageUsage(owner.id)).live).toBe(BigInt(5));
  });

  it("requires a valid Content-Length", async () => {
    const owner = await createUser();
    actAs(owner);
    for (const len of [undefined, "-5", "abc"]) {
      const headers: Record<string, string> = { "x-display-name": "x.txt", "content-type": "text/plain" };
      if (len !== undefined) headers["content-length"] = len;
      const res = await rawUpload(headers, len === undefined ? undefined : Buffer.from("x"));
      expect(res.status).toBe(400);
      expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: "Content-Length header is required" });
    }
  });

  it("accepts an empty file (Content-Length 0)", async () => {
    const owner = await createUser();
    actAs(owner);
    const res = await rawUpload({ "content-length": "0", "x-display-name": ".gitkeep", "content-type": "text/plain" });
    expect(res.status).toBe(201);
    const { id } = await readJson<{ id: string }>(res);
    expect(await fileRow(id)).toMatchObject({ displayName: ".gitkeep", size: BigInt(0), sha256: sha256("") });
  });

  it("rejects declared sizes above the 2 GiB cap before reading the body", async () => {
    const owner = await createUser();
    actAs(owner);
    const res = await rawUpload(
      { "content-length": String(2 * 1024 ** 3 + 1), "x-display-name": "huge.bin" },
      Buffer.from("x"),
    );
    expect(res.status).toBe(400);
    expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: "File exceeds the 2 GiB upload limit" });
  });

  it("validates name, MIME type, folder path, visibility, password and expiry", async () => {
    const owner = await createUser();
    actAs(owner);
    const base = { "content-length": "1", "content-type": "text/plain", "x-display-name": "ok.txt" };
    const cases: [Record<string, string>, RegExp][] = [
      [{ "x-display-name": "" }, /Invalid input|expected string/i],
      [{ "x-display-name": encodeURIComponent("\u0000\u0001") }, /Name is required/],
      [{ "content-type": "not a mime" }, /Invalid MIME type/],
      [{ "x-folder-path": encodeURIComponent("/a/../b") }, /Invalid folder path/],
      [{ "x-visibility": "SECRET" }, /Invalid option|expected one of/i],
      [{ "x-file-password": "abc" }, /Password must be 4-128 characters/],
      [{ "x-file-password": "a".repeat(129) }, /Password must be 4-128 characters/],
      [{ "x-expires-at": "tomorrow" }, /Invalid ISO datetime|Invalid/i],
      [{ "x-expires-at": new Date(Date.now() - 60_000).toISOString() }, /Expiration must be a future date/],
    ];
    for (const [override, message] of cases) {
      const headers = { ...base, ...override };
      if (override["x-display-name"] === "") delete (headers as Record<string, string>)["x-display-name"];
      const res = await rawUpload(headers, Buffer.from("x"));
      expect(res.status, JSON.stringify(override)).toBe(400);
      const body = await readJson<ApiErr>(res);
      expect(body.code).toBe("BAD_REQUEST");
      expect(body.message).toMatch(message);
    }
    expect(await db.file.count({ where: { ownerId: owner.id } })).toBe(0);
  });

  it("sanitises path separators and control characters out of display names", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "  a/b\\c\u0007.txt  " });
    expect((await fileRow(id)).displayName).toBe("a_b\\c.txt");
  });

  it("falls back to the raw header when the name is not valid URI encoding", async () => {
    const owner = await createUser();
    actAs(owner);
    const res = await rawUpload({ "content-length": "1", "content-type": "text/plain", "x-display-name": "100%.txt" }, Buffer.from("x"));
    expect(res.status).toBe(201);
    const { id } = await readJson<{ id: string }>(res);
    expect((await fileRow(id)).displayName).toBe("100%.txt");
  });

  it("hashes an optional 4-128 character password and stores a future expiry", async () => {
    const owner = await createUser();
    actAs(owner);
    const expiresAt = new Date(Date.now() + 3_600_000);
    const { id } = await uploadFile({ password: "pässwörd", expiresAt });
    const row = await fileRow(id);
    expect(row.accessPasswordHash).toBeTruthy();
    expect(row.accessPasswordHash).not.toContain("pässwör");
    expect(await verifyFilePassword("pässwörd", row.accessPasswordHash!)).toBe(true);
    expect(row.expiresAt?.toISOString()).toBe(expiresAt.toISOString());
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.upload", targetId: id } });
    expect(audit.metadata).toMatchObject({ passwordProtected: true, expiresAt: expiresAt.toISOString() });
  });

  it("rejects a body shorter than the declared length and leaves no object or row", async () => {
    const owner = await createUser();
    actAs(owner);
    const res = await rawUpload(
      { "content-length": "10", "content-type": "text/plain", "x-display-name": "short.txt" },
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("abc"));
          c.close();
        },
      }),
    );
    expect(res.status).toBe(400);
    expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: "Upload was incomplete. Please try again." });
    expect(await db.file.count({ where: { ownerId: owner.id } })).toBe(0);
  });

  describe("content sniffing", () => {
    it("relabels octet-stream content by its magic bytes", async () => {
      const owner = await createUser();
      actAs(owner);
      const png = await uploadFile({ name: "pic", content: await makePng(32, 32), mimeType: "application/octet-stream" });
      expect((await fileRow(png.id)).mimeType).toBe("image/png");
      const pdf = await uploadFile({ name: "doc", content: pdfBytes(), mimeType: "application/octet-stream" });
      expect((await fileRow(pdf.id)).mimeType).toBe("application/pdf");
      const bin = await uploadFile({ name: "blob", content: "no magic", mimeType: "application/octet-stream" });
      expect((await fileRow(bin.id)).mimeType).toBe("application/octet-stream");
    });

    it("corrects a wrong inline type to the real one", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ name: "pic.jpg", content: await makePng(16, 16), mimeType: "image/jpeg" });
      expect((await fileRow(id)).mimeType).toBe("image/png");
    });

    it("rejects inline types whose content does not match, removing the stored object", async () => {
      const owner = await createUser();
      actAs(owner);
      const res = await uploadFileRaw({ name: "fake.png", content: "<script>alert(1)</script>", mimeType: "image/png" });
      expect(res.status).toBe(400);
      expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: "The file's content does not match its type" });
      expect(await db.file.count({ where: { ownerId: owner.id } })).toBe(0);
      const { listObjects } = await import("@/lib/storage");
      const keys: string[] = [];
      for await (const o of listObjects("files/")) keys.push(o.name);
      const rows = await db.file.findMany({ select: { objectKey: true } });
      // Compensation removed the object: every stored file object has a row.
      expect(keys.filter((k) => !rows.some((r) => r.objectKey === k))).toEqual([]);
    });

    it("keeps non-inline declared types as-is (served safely elsewhere)", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ name: "page.html", content: "<html></html>", mimeType: "text/html" });
      expect((await fileRow(id)).mimeType).toBe("text/html");
    });
  });

  describe("duplicates", () => {
    it("reports identical files the uploader can already read (max 3), never other users' private ones", async () => {
      const owner = await createUser();
      const stranger = await createUser();
      const content = `dup content ${Math.random()}`;
      actAs(stranger);
      await uploadFile({ name: "theirs.txt", content });
      actAs(owner);
      const first = await uploadFile({ name: "one.txt", content, folderPath: "/x" });
      expect(first.duplicates).toEqual([]);
      for (let i = 2; i <= 4; i++) await uploadFile({ name: `copy${i}.txt`, content });
      const last = await uploadFile({ name: "last.txt", content });
      expect(last.duplicates).toHaveLength(3);
      expect(last.duplicates[0]).toEqual({ id: first.id, displayName: "one.txt", folderPath: "/x", ownerName: owner.name });
      expect(await db.file.count({ where: { sha256: sha256(content) } })).toBe(6);
    });
  });

  describe("quota", () => {
    it("rejects uploads that would exceed the owner's quota before storing anything", async () => {
      const owner = await createUser();
      await db.user.update({ where: { id: owner.id }, data: { storageQuota: BigInt(20) } });
      actAs(owner);
      await uploadFile({ content: "x".repeat(15) });
      const res = await uploadFileRaw({ content: "y".repeat(6) });
      expect(res.status).toBe(400);
      const body = await readJson<ApiErr>(res);
      expect(body.code).toBe("BAD_REQUEST");
      expect(body.message).toMatch(/^Storage quota exceeded/);
      expect(await db.file.count({ where: { ownerId: owner.id } })).toBe(1);
      // Exactly filling the quota is fine.
      expect((await uploadFileRaw({ content: "z".repeat(5) })).status).toBe(201);
    });

    it("never limits SUPERADMIN", async () => {
      const sa = await createUser({ role: "SUPERADMIN" });
      await db.user.update({ where: { id: sa.id }, data: { storageQuota: BigInt(1) } });
      actAs(sa);
      expect((await uploadFileRaw({ content: "plenty of bytes" })).status).toBe(201);
    });
  });

  describe("folder permissions", () => {
    it("lets only EDITOR+ upload into someone else's folder", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      const editor = await createUser();
      const sa = await createUser({ role: "SUPERADMIN" });
      const folder = await db.folder.create({ data: { path: "/owned", name: "owned", ownerId: owner.id } });
      await db.folderPermission.create({ data: { folderId: folder.id, userId: viewer.id, role: "VIEWER" } });
      await db.folderPermission.create({ data: { folderId: folder.id, userId: editor.id, role: "EDITOR" } });

      actAs(viewer);
      const denied = await uploadFileRaw({ folderPath: "/owned/sub" });
      expect(denied.status).toBe(403);
      expect(await readJson(denied)).toEqual({
        code: "FORBIDDEN",
        message: "You do not have permission to add files to this folder",
      });

      actAs(editor);
      expect((await uploadFileRaw({ folderPath: "/owned/sub" })).status).toBe(201);
      actAs(owner);
      expect((await uploadFileRaw({ folderPath: "/owned" })).status).toBe(201);
      actAs(sa);
      expect((await uploadFileRaw({ folderPath: "/owned" })).status).toBe(201);
      expect(await db.file.count({ where: { folderPath: { startsWith: "/owned" } } })).toBe(3);
    });

    it("a file grant elsewhere does not open someone else's folder", async () => {
      const owner = await createUser();
      const other = await createUser();
      await db.folder.create({ data: { path: "/private-folder", name: "private-folder", ownerId: owner.id } });
      actAs(owner);
      const f = await uploadFile({ folderPath: "/private-folder" });
      await grantFile(f.id, other.id, "ADMIN");
      actAs(other);
      expect((await uploadFileRaw({ folderPath: "/private-folder" })).status).toBe(403);
    });
  });

  it("rate-limits each user to 300 uploads per minute", async () => {
    const owner = await createUser();
    actAs(owner);
    const key = redisKey(NS.ratelimit, `upload:${owner.id}`);
    const now = Date.now();
    const members: (string | number)[] = [];
    for (let i = 0; i < 300; i++) members.push(now, `${now}:seed-${i}`);
    await redis.zadd(key, ...members);

    const res = await uploadFileRaw();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await readJson(res)).toEqual({ code: "RATE_LIMITED", message: "Too many uploads" });
    expect(await db.file.count({ where: { ownerId: owner.id } })).toBe(0);

    // Another user is unaffected.
    const other = await createUser();
    actAs(other);
    expect((await uploadFileRaw()).status).toBe(201);
    expect(await auditCount("file.upload")).toBeGreaterThan(0);
  });

  it("removes no objects on success: the stored object matches the row", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "persisted" });
    expect(await objectExists((await fileRow(id)).objectKey)).toBe(true);
  });
});
