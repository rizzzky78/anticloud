import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { redis, redisKey, NS } from "@/lib/redis";
import { getFileMeta } from "@/lib/file-meta";
import { buildObjectKey, putObject, KeyPrefix } from "@/lib/storage";
import {
  deleteFileVersion,
  listFileVersions,
  pruneVersions,
  replaceFileContent,
  restoreFileVersion,
  versionObjectKeys,
} from "@/lib/versions";
import { actAs, createUser, uploadFile, type TestUser } from "../../../helpers";
import { fileRow, objectExists, readObject, sha256 } from "../../../helpers/files-core";

async function storeContent(text: string) {
  const { key } = buildObjectKey();
  await putObject(key, text);
  return key;
}

async function replaceWith(fileId: string, text: string, actor: TestUser, mimeType = "text/plain") {
  const key = await storeContent(text);
  const res = await replaceFileContent({
    fileId,
    newObjectKey: key,
    mimeType,
    size: BigInt(Buffer.byteLength(text)),
    sha256: sha256(text),
    actorId: actor.id,
  });
  return { key, ...res };
}

describe("lib/versions", () => {
  it("FILE_VERSION_LIMIT is 5 in the test environment", () => {
    expect(env.FILE_VERSION_LIMIT).toBe(5);
  });

  it("replaceFileContent swaps the live binary and snapshots the previous one", async () => {
    const owner = await createUser({ name: "Original Uploader" });
    const editor = await createUser();
    actAs(owner);
    const up = await uploadFile({ name: "doc.txt", content: "v1 content" });
    const before = await fileRow(up.id);
    await getFileMeta(up.id); // warm the cache

    const { key, version } = await replaceWith(up.id, "v2 content!", editor, "text/markdown");
    expect(version).toBe(2);

    const after = await fileRow(up.id);
    expect(after).toMatchObject({
      objectKey: key,
      mimeType: "text/markdown",
      size: BigInt(11),
      sha256: sha256("v2 content!"),
      version: 2,
      contentUploadedById: editor.id,
      thumbnailKey: null,
    });
    expect(after.contentUpdatedAt.getTime()).toBeGreaterThanOrEqual(before.contentUpdatedAt.getTime());
    expect(await redis.exists(redisKey(NS.filemeta, up.id))).toBe(0);

    const history = await listFileVersions(up.id);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      version: 1,
      mimeType: "text/plain",
      size: "10",
      uploadedBy: { id: owner.id, name: "Original Uploader" },
      uploadedAt: before.contentUpdatedAt.toISOString(),
    });
    // Old binary kept untouched in storage.
    expect((await readObject(before.objectKey)).toString()).toBe("v1 content");
    expect(await versionObjectKeys(up.id)).toEqual([before.objectKey]);
  });

  it("replaceFileContent rejects unknown files and concurrent replaces", async () => {
    const owner = await createUser();
    await expect(
      replaceFileContent({ fileId: "missing", newObjectKey: "x", mimeType: "text/plain", size: BigInt(1), actorId: owner.id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    actAs(owner);
    const up = await uploadFile();
    const [a, b] = await Promise.allSettled([replaceWith(up.id, "race A", owner), replaceWith(up.id, "race B", owner)]);
    const outcomes = [a, b].map((r) => r.status);
    // Optimistic locking: the loser is told to retry rather than losing a snapshot.
    if (outcomes.includes("rejected")) {
      const rejected = [a, b].find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(rejected.reason).toMatchObject({ code: "CONFLICT" });
      expect((await fileRow(up.id)).version).toBe(2);
      expect(await db.fileVersion.count({ where: { fileId: up.id } })).toBe(1);
    } else {
      expect((await fileRow(up.id)).version).toBe(3);
      expect(await db.fileVersion.count({ where: { fileId: up.id } })).toBe(2);
    }
  });

  it("keeps only the newest FILE_VERSION_LIMIT versions and deletes pruned binaries", async () => {
    const owner = await createUser();
    actAs(owner);
    const up = await uploadFile({ content: "c1" });
    const firstKey = (await fileRow(up.id)).objectKey;
    const keys: string[] = [firstKey];
    for (let i = 2; i <= 8; i++) keys.push((await replaceWith(up.id, `c${i}`, owner)).key);

    const versions = await listFileVersions(up.id);
    expect(versions.map((v) => v.version)).toEqual([7, 6, 5, 4, 3]);
    expect((await fileRow(up.id)).version).toBe(8);
    // c1 and c2 were pruned, c3..c7 remain, c8 is live.
    expect(await objectExists(keys[0])).toBe(false);
    expect(await objectExists(keys[1])).toBe(false);
    for (const k of keys.slice(2)) expect(await objectExists(k)).toBe(true);
    expect(await pruneVersions(up.id)).toBe(0);
  });

  it("restoreFileVersion makes a version live again and snapshots the current content", async () => {
    const owner = await createUser();
    const editor = await createUser();
    actAs(owner);
    const up = await uploadFile({ content: "orig" });
    const origKey = (await fileRow(up.id)).objectKey;
    await replaceWith(up.id, "newer", owner);
    const [v1] = await listFileVersions(up.id);

    const res = await restoreFileVersion(v1.id, editor.id);
    expect(res).toEqual({ fileId: up.id, restoredVersion: 1 });

    const live = await fileRow(up.id);
    expect(live).toMatchObject({ objectKey: origKey, version: 3, sha256: sha256("orig"), contentUploadedById: editor.id });
    const history = await listFileVersions(up.id);
    expect(history.map((v) => v.version)).toEqual([2]);
    expect(await db.fileVersion.findUnique({ where: { id: v1.id } })).toBeNull();
    expect((await readObject(live.objectKey)).toString()).toBe("orig");

    await expect(restoreFileVersion("missing", editor.id)).rejects.toMatchObject({ code: "NOT_FOUND", message: "Version not found" });
  });

  it("restoring/replacing drops the old thumbnail object and queues a new one for images", async () => {
    const owner = await createUser();
    actAs(owner);
    const up = await uploadFile({ content: "plain" });
    const { key: thumbKey } = buildObjectKey({ prefix: KeyPrefix.thumbnail });
    await putObject(thumbKey, "old thumb");
    await db.file.update({ where: { id: up.id }, data: { thumbnailKey: thumbKey } });

    const jobsBefore = await db.job.count({ where: { type: "THUMBNAIL" } });
    await replaceWith(up.id, "img", owner, "image/png");
    expect(await objectExists(thumbKey)).toBe(false);
    const jobs = await db.job.findMany({ where: { type: "THUMBNAIL" }, orderBy: { createdAt: "desc" } });
    expect(jobs.length).toBe(jobsBefore + 1);
    expect(jobs[0].payload).toEqual({ fileId: up.id });
  });

  it("deleteFileVersion removes the row and binary", async () => {
    const owner = await createUser();
    actAs(owner);
    const up = await uploadFile({ content: "keep me" });
    const oldKey = (await fileRow(up.id)).objectKey;
    await replaceWith(up.id, "replacement", owner);
    const [v] = await listFileVersions(up.id);

    expect(await deleteFileVersion(v.id)).toEqual({ fileId: up.id, version: 1 });
    expect(await listFileVersions(up.id)).toEqual([]);
    expect(await objectExists(oldKey)).toBe(false);
    await expect(deleteFileVersion(v.id)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("records a null uploader when the previous uploader account is gone", async () => {
    const owner = await createUser();
    const temp = await createUser();
    actAs(owner);
    const up = await uploadFile({ content: "by temp" });
    await db.file.update({ where: { id: up.id }, data: { contentUploadedById: temp.id } });
    await db.user.delete({ where: { id: temp.id } });

    await replaceWith(up.id, "next", owner);
    const [v] = await listFileVersions(up.id);
    // contentUploadedById is a plain column (no FK): the dangling id resolves to no user.
    expect(v.uploadedBy).toBeNull();
    expect((await db.fileVersion.findUniqueOrThrow({ where: { id: v.id } })).uploadedById).toBeNull();
  });
});
