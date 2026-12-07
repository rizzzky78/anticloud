import { describe, expect, it } from "vitest";
import { PUT as replace } from "@/app/api/files/[id]/replace/route";
import { GET as versionDownload } from "@/app/api/files/[id]/versions/[versionId]/route";
import { unlockFile } from "@/actions/file-config";
import { db } from "@/lib/db";
import { redis, redisKey, NS } from "@/lib/redis";
import { getStorageUsage } from "@/lib/quota";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, readJson, uploadFile } from "../../../helpers";
import { auditCount, fileRow, grantFile, makePng, objectExists, readBytes, readObject, sha256 } from "../../../helpers/files-core";

function put(id: string, content: string | Buffer | undefined, headers: Record<string, string> = {}) {
  const body = content === undefined ? undefined : Buffer.from(content);
  return callRoute(replace, {
    method: "PUT",
    path: `/api/files/${id}/replace`,
    params: { id },
    body,
    headers: body ? { "content-length": String(body.length), "content-type": "text/plain", ...headers } : headers,
  });
}

function getVersion(id: string, versionId: string, query = "") {
  return callRoute(versionDownload, {
    path: `/api/files/${id}/versions/${versionId}${query}`,
    params: { id, versionId },
  });
}

describe("PUT /api/files/[id]/replace", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    const res = await put("anything", "x");
    expect(res.status).toBe(401);
    expect(await readJson(res)).toEqual({ code: "UNAUTHORIZED", message: "Authentication required" });
  });

  it("stores new content under a new key, keeps the old one as a version and reports the version", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "first" });
    const before = await fileRow(id);
    await getStorageUsage(owner.id);
    const epoch = Number((await redis.get("search:epoch")) ?? 0);

    const res = await put(id, "second version", { "content-type": "text/markdown" });
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ id, version: 2 });

    const after = await fileRow(id);
    expect(after.objectKey).not.toBe(before.objectKey);
    expect(after).toMatchObject({ version: 2, mimeType: "text/markdown", size: BigInt(14), sha256: sha256("second version") });
    expect((await readObject(after.objectKey)).toString()).toBe("second version");
    expect((await readObject(before.objectKey)).toString()).toBe("first");
    expect(await db.fileVersion.findFirst({ where: { fileId: id } })).toMatchObject({ version: 1, objectKey: before.objectKey });
    expect(await redis.exists(redisKey(NS.usage, owner.id))).toBe(0);
    expect(Number(await redis.get("search:epoch"))).toBeGreaterThan(epoch);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.replace", targetId: id } });
    expect(audit.metadata).toMatchObject({ previousVersion: 1, version: 2, size: "14", mimeType: "text/markdown" });
  });

  it("keeps the current MIME type when none or an invalid one is sent", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "a", mimeType: "text/csv" });
    expect((await put(id, "b", { "content-type": "garbage" })).status).toBe(200);
    expect((await fileRow(id)).mimeType).toBe("text/csv");
  });

  it("lets EDITOR grantees replace (and notifies the owner); VIEWERs and strangers get 404", async () => {
    const owner = await createUser();
    const editor = await createUser({ name: "Eddie Editor" });
    const viewer = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "shared.txt", content: "v1", visibility: "PUBLIC" });
    await grantFile(id, editor.id, "EDITOR");
    await grantFile(id, viewer.id, "VIEWER");

    for (const u of [viewer, stranger]) {
      actAs(u);
      const res = await put(id, "nope");
      expect(res.status).toBe(404);
      expect(await readJson(res)).toEqual({ code: "NOT_FOUND", message: "Not found" });
    }
    actAs(editor);
    expect((await put(id, "edited")).status).toBe(200);
    const row = await fileRow(id);
    expect(row.contentUploadedById).toBe(editor.id);
    const note = await db.notification.findFirst({ where: { userId: owner.id, type: "FILE_UPDATE" } });
    expect(note?.message).toBe(`Eddie Editor uploaded a new version (v2) of "shared.txt".`);
  });

  it("404s for missing and soft-deleted files", async () => {
    const owner = await createUser();
    actAs(owner);
    expect((await put("missing", "x")).status).toBe(404);
    const { id } = await uploadFile();
    await db.file.update({ where: { id }, data: { deletedAt: new Date() } });
    expect((await put(id, "x")).status).toBe(404);
  });

  it("returns 423 for read-only files except for SUPERADMIN", async () => {
    const owner = await createUser();
    const sa = await createUser({ role: "SUPERADMIN" });
    actAs(owner);
    const { id } = await uploadFile({ content: "locked" });
    await db.file.update({ where: { id }, data: { isReadOnly: true } });
    const res = await put(id, "x");
    expect(res.status).toBe(423);
    expect(await readJson(res)).toEqual({ code: "READ_ONLY", message: "This file is read-only" });
    actAs(sa);
    expect((await put(id, "override")).status).toBe(200);
  });

  it("validates Content-Length, size cap and body", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    const noLength = await put(id, undefined);
    expect(noLength.status).toBe(400);
    expect(await readJson(noLength)).toEqual({ code: "BAD_REQUEST", message: "Content-Length header is required" });

    const huge = await callRoute(replace, {
      method: "PUT",
      path: `/api/files/${id}/replace`,
      params: { id },
      body: Buffer.from("x"),
      headers: { "content-length": String(2 * 1024 ** 3 + 1) },
    });
    expect(huge.status).toBe(400);
    expect(await readJson(huge)).toEqual({ code: "BAD_REQUEST", message: "File exceeds the 2 GiB upload limit" });

    const noBody = await callRoute(replace, {
      method: "PUT",
      path: `/api/files/${id}/replace`,
      params: { id },
      headers: { "content-length": "5" },
    });
    expect(noBody.status).toBe(400);
    expect(await readJson(noBody)).toEqual({ code: "BAD_REQUEST", message: "Request body is empty" });
    expect((await fileRow(id)).version).toBe(1);
  });

  it("rejects a truncated body and removes the partial object", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "orig" });
    const res = await callRoute(replace, {
      method: "PUT",
      path: `/api/files/${id}/replace`,
      params: { id },
      body: Buffer.from("abc"),
      headers: { "content-length": "10", "content-type": "text/plain" },
    });
    expect(res.status).toBe(400);
    expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: "Upload was incomplete. Please try again." });
    expect((await fileRow(id)).version).toBe(1);
    // Every stored file object is still referenced by a file or version row.
    const keys = new Set([
      ...(await db.file.findMany({ select: { objectKey: true } })).map((r) => r.objectKey),
      ...(await db.fileVersion.findMany({ select: { objectKey: true } })).map((r) => r.objectKey),
    ]);
    const { listObjects } = await import("@/lib/storage");
    for await (const o of listObjects("files/")) expect(keys.has(o.name), o.name).toBe(true);
  });

  it("rejects content that contradicts an inline type and keeps the file unchanged", async () => {
    const owner = await createUser();
    actAs(owner);
    const png = await makePng(8, 8);
    const { id } = await uploadFile({ name: "pic.png", content: png, mimeType: "image/png" });
    const res = await put(id, "not an image", { "content-type": "image/png" });
    expect(res.status).toBe(400);
    expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: "The file's content does not match its type" });
    const row = await fileRow(id);
    expect(row.version).toBe(1);
    expect(await readObject(row.objectKey)).toEqual(png);
    expect(await db.fileVersion.count({ where: { fileId: id } })).toBe(0);
  });

  it("charges the full new size against the owner's quota", async () => {
    const owner = await createUser();
    await db.user.update({ where: { id: owner.id }, data: { storageQuota: BigInt(30) } });
    actAs(owner);
    const { id } = await uploadFile({ content: "x".repeat(10) });
    const res = await put(id, "y".repeat(21));
    expect(res.status).toBe(400);
    expect((await readJson<{ message: string }>(res)).message).toMatch(/^Storage quota exceeded/);
    expect((await put(id, "y".repeat(20))).status).toBe(200);
  });

  it("rate-limits replaces at 20 per minute per user", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    const key = redisKey(NS.ratelimit, `replace:${owner.id}`);
    const now = Date.now();
    const members: (string | number)[] = [];
    for (let i = 0; i < 20; i++) members.push(now, `${now}:seed-${i}`);
    await redis.zadd(key, ...members);
    const res = await put(id, "x");
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
    expect(await readJson(res)).toEqual({ code: "RATE_LIMITED", message: "Too many uploads" });
  });

  it("does not count recent uploads against the replace budget (folder upload, then replace)", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "before" });
    // 25 uploads in the last minute: well within the 300/min upload limit,
    // and above the 20/min replace limit if the two shared a bucket.
    const key = redisKey(NS.ratelimit, `upload:${owner.id}`);
    const now = Date.now();
    const members: (string | number)[] = [];
    for (let i = 0; i < 25; i++) members.push(now, `${now}:seed-${i}`);
    await redis.zadd(key, ...members);
    const uploadsBefore = await redis.zcard(key); // 25 seeded + the setup upload

    expect((await put(id, "after")).status).toBe(200);
    // ...and a replace does not consume upload budget either.
    expect(await redis.zcard(key)).toBe(uploadsBefore);
    expect(await redis.zcard(redisKey(NS.ratelimit, `replace:${owner.id}`))).toBe(1);
  });

  it("prunes history to FILE_VERSION_LIMIT (5) across repeated replaces", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "r1" });
    const keys = [(await fileRow(id)).objectKey];
    for (let i = 2; i <= 7; i++) {
      expect((await put(id, `r${i}`)).status).toBe(200);
      keys.push((await fileRow(id)).objectKey);
    }
    const versions = await db.fileVersion.findMany({ where: { fileId: id }, orderBy: { version: "asc" } });
    expect(versions.map((v) => v.version)).toEqual([2, 3, 4, 5, 6]);
    expect(await objectExists(keys[0])).toBe(false);
    expect(await objectExists(keys[6])).toBe(true);
  });
});

describe("GET /api/files/[id]/versions/[versionId]", () => {
  async function fileWithHistory(opts: { password?: string; visibility?: "PUBLIC" | "PRIVATE" } = {}) {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "report.txt", content: "old content", ...opts });
    expect((await put(id, "new content")).status).toBe(200);
    const version = await db.fileVersion.findFirstOrThrow({ where: { fileId: id } });
    return { owner, id, version };
  }

  it("streams a historical version to readers with a versioned filename", async () => {
    const { id, version } = await fileWithHistory();
    const res = await getVersion(id, version.id);
    expect(res.status).toBe(200);
    expect((await readBytes(res)).toString()).toBe("old content");
    expect(res.headers.get("content-disposition")).toMatch(/^inline; filename="v1 - report.txt"/);
    expect(res.headers.get("content-length")).toBe("11");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(await auditCount("file.version_download", id)).toBe(1);

    const forced = await getVersion(id, version.id, "?download=1");
    expect(forced.headers.get("content-type")).toBe("application/octet-stream");
    expect(forced.headers.get("content-disposition")).toMatch(/^attachment/);
  });

  it("404s for anonymous callers, strangers, mismatched ids and trashed files", async () => {
    const { id, version } = await fileWithHistory();
    const other = await fileWithHistory();

    actAsAnonymous();
    expect((await getVersion(id, version.id)).status).toBe(404);
    const stranger = await createUser();
    actAs(stranger);
    expect((await getVersion(id, version.id)).status).toBe(404);

    actAs(other.owner);
    // A version id paired with another file's id.
    expect((await getVersion(other.id, version.id)).status).toBe(404);
    expect((await getVersion(other.id, "missing")).status).toBe(404);
    await db.file.update({ where: { id: other.id }, data: { deletedAt: new Date() } });
    expect((await getVersion(other.id, other.version.id)).status).toBe(404);
  });

  it("serves history to VIEWER grantees and readers of public files", async () => {
    const { id, version } = await fileWithHistory({ visibility: "PUBLIC" });
    const reader = await createUser();
    actAs(reader);
    expect((await getVersion(id, version.id)).status).toBe(200);
  });

  it("honours the file password for non-managers", async () => {
    const { id, version } = await fileWithHistory({ visibility: "PUBLIC", password: "pw99" });
    expect((await getVersion(id, version.id)).status).toBe(200); // owner bypasses
    const reader = await createUser();
    actAs(reader);
    expect((await getVersion(id, version.id)).status).toBe(404);
    expectOk(await unlockFile({ fileId: id, password: "pw99" }));
    expect((await getVersion(id, version.id)).status).toBe(200);
  });
});
