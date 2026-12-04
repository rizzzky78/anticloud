import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { redis, redisKey, NS } from "@/lib/redis";
import {
  TRASH_RETENTION_MS,
  cleanupArchives,
  cleanupShares,
  expireFiles,
  hardDeleteFile,
  purgeTrash,
  runMaintenance,
  sweepOrphanObjects,
} from "@/lib/maintenance";
import { getFileMeta } from "@/lib/file-meta";
import { getStorageUsage } from "@/lib/quota";
import { buildObjectKey, putObject, KeyPrefix } from "@/lib/storage";
import { actAs, createUser, uploadFile } from "../../../helpers";
import { fileRow, grantFile, objectExists } from "../../../helpers/files-core";

const DAY = 24 * 60 * 60 * 1000;

async function storedObject(prefix: KeyPrefix, text = "x") {
  const { key } = buildObjectKey({ prefix });
  await putObject(key, text);
  return key;
}

describe("lib/maintenance", () => {
  beforeEach(async () => {
    await redis.del("maintenance:lock", "maintenance:orphan-sweep");
  });

  it("hardDeleteFile removes the row (cascading children), binary, versions, thumbnail and caches", async () => {
    const owner = await createUser();
    const viewer = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "doomed" });
    const live = await fileRow(id);
    const versionKey = await storedObject(KeyPrefix.file, "old");
    const thumbKey = await storedObject(KeyPrefix.thumbnail, "thumb");
    await db.fileVersion.create({
      data: { fileId: id, version: 1, objectKey: versionKey, mimeType: "text/plain", size: BigInt(3), uploadedAt: new Date() },
    });
    await db.file.update({ where: { id }, data: { thumbnailKey: thumbKey } });
    await grantFile(id, viewer.id, "VIEWER");
    await getFileMeta(id);
    await getStorageUsage(owner.id);

    await hardDeleteFile(id);

    expect(await db.file.findUnique({ where: { id } })).toBeNull();
    expect(await db.fileVersion.count({ where: { fileId: id } })).toBe(0);
    expect(await db.filePermission.count({ where: { fileId: id } })).toBe(0);
    for (const key of [live.objectKey, versionKey, thumbKey]) expect(await objectExists(key)).toBe(false);
    expect(await redis.exists(redisKey(NS.filemeta, id))).toBe(0);
    expect(await redis.exists(redisKey(NS.usage, owner.id))).toBe(0);
    expect(await redis.get(redisKey(NS.perm, "epoch", "f", id))).not.toBeNull();

    // Unknown ids are ignored.
    await expect(hardDeleteFile("missing")).resolves.toBeUndefined();
  });

  it("expireFiles moves files whose TTL passed into the recycle bin", async () => {
    const owner = await createUser();
    actAs(owner);
    const past = await uploadFile();
    const future = await uploadFile({ expiresAt: new Date(Date.now() + DAY) });
    const already = await uploadFile();
    await db.file.update({ where: { id: past.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const trashedAt = new Date(Date.now() - DAY);
    await db.file.update({ where: { id: already.id }, data: { expiresAt: new Date(Date.now() - 1000), deletedAt: trashedAt } });

    const now = new Date();
    expect(await expireFiles(now)).toBe(1);
    expect((await fileRow(past.id)).deletedAt).toEqual(now);
    expect((await fileRow(future.id)).deletedAt).toBeNull();
    expect((await fileRow(already.id)).deletedAt).toEqual(trashedAt);
    expect(await expireFiles(now)).toBe(0);
  });

  it("purgeTrash hard-deletes only entries older than the 30-day retention", async () => {
    const owner = await createUser();
    actAs(owner);
    const old = await uploadFile();
    const recent = await uploadFile();
    const live = await uploadFile();
    await db.file.update({ where: { id: old.id }, data: { deletedAt: new Date(Date.now() - TRASH_RETENTION_MS - 60_000) } });
    await db.file.update({ where: { id: recent.id }, data: { deletedAt: new Date(Date.now() - DAY) } });
    const oldKey = (await fileRow(old.id)).objectKey;

    expect(await purgeTrash()).toBe(1);
    expect(await db.file.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await objectExists(oldKey)).toBe(false);
    expect(await db.file.findUnique({ where: { id: recent.id } })).not.toBeNull();
    expect(await db.file.findUnique({ where: { id: live.id } })).not.toBeNull();
    // A later "now" makes the recent one eligible too.
    expect(await purgeTrash(new Date(Date.now() + TRASH_RETENTION_MS))).toBeGreaterThanOrEqual(1);
    expect(await db.file.findUnique({ where: { id: recent.id } })).toBeNull();
    expect(await db.file.findUnique({ where: { id: live.id } })).not.toBeNull();
  });

  it("cleanupShares drops expired file, group and folder grants and long-dead share links", async () => {
    const owner = await createUser();
    const other = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    const past = new Date(Date.now() - 1000);
    await grantFile(id, other.id, "VIEWER", past);
    const group = await db.group.create({ data: { name: `cleanup-${Date.now()}` } });
    await db.fileGroupPermission.create({ data: { fileId: id, groupId: group.id, role: "VIEWER", expiresAt: past } });
    const folder = await db.folder.create({ data: { path: "/cleanup", name: "cleanup", ownerId: owner.id } });
    await db.folderPermission.create({ data: { folderId: folder.id, userId: other.id, role: "VIEWER", expiresAt: past } });
    const keep = await createUser();
    await grantFile(id, keep.id, "VIEWER", new Date(Date.now() + DAY));

    expect(await cleanupShares()).toBe(3);
    expect(await db.filePermission.findMany({ where: { fileId: id }, select: { userId: true } })).toEqual([{ userId: keep.id }]);
    expect(await db.fileGroupPermission.count()).toBe(0);
    expect(await db.folderPermission.count()).toBe(0);
  });

  it("cleanupArchives removes bulk-download ZIPs older than 24h only", async () => {
    const archive = await storedObject(KeyPrefix.archive, "zip");
    const file = await storedObject(KeyPrefix.file, "keep");
    expect(await cleanupArchives(new Date())).toBe(0);
    expect(await objectExists(archive)).toBe(true);

    expect(await cleanupArchives(new Date(Date.now() + DAY + 60_000))).toBeGreaterThanOrEqual(1);
    expect(await objectExists(archive)).toBe(false);
    expect(await objectExists(file)).toBe(true);
  });

  it("sweepOrphanObjects removes unreferenced objects past the grace window, once a day", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    const referenced = (await fileRow(id)).objectKey;
    const orphanFile = await storedObject(KeyPrefix.file);
    const orphanThumb = await storedObject(KeyPrefix.thumbnail);
    const orphanDerived = await storedObject(KeyPrefix.derived);
    const usedThumb = await storedObject(KeyPrefix.thumbnail);
    await db.file.update({ where: { id }, data: { thumbnailKey: usedThumb } });
    const versionKey = await storedObject(KeyPrefix.file);
    await db.fileVersion.create({
      data: { fileId: id, version: 0, objectKey: versionKey, mimeType: "text/plain", size: BigInt(1), uploadedAt: new Date() },
    });
    const avatarKey = await storedObject(KeyPrefix.avatar);
    await db.user.update({ where: { id: owner.id }, data: { avatarKey } });
    const archive = await storedObject(KeyPrefix.archive);

    // Everything is younger than the 24h grace window right now.
    expect(await sweepOrphanObjects(new Date())).toBe(0);
    expect(await objectExists(orphanFile)).toBe(true);
    // The pass is rate-limited to once a day.
    expect(await sweepOrphanObjects(new Date(Date.now() + 2 * DAY))).toBe(0);

    await redis.del("maintenance:orphan-sweep");
    // Earlier tests in this file left unreferenced objects too, so at least our three go.
    expect(await sweepOrphanObjects(new Date(Date.now() + 2 * DAY))).toBeGreaterThanOrEqual(3);
    for (const k of [orphanFile, orphanThumb, orphanDerived]) expect(await objectExists(k)).toBe(false);
    for (const k of [referenced, usedThumb, versionKey, avatarKey, archive]) expect(await objectExists(k)).toBe(true);
  });

  it("runMaintenance runs every task under a lock and reports counts", async () => {
    const owner = await createUser();
    actAs(owner);
    const exp = await uploadFile();
    await db.file.update({ where: { id: exp.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const epochBefore = Number((await redis.get("search:epoch")) ?? 0);

    const report = await runMaintenance();
    expect(report).toMatchObject({ ran: true, expired: 1, purged: 0 });
    expect((await fileRow(exp.id)).deletedAt).not.toBeNull();
    expect(await redis.exists("maintenance:lock")).toBe(0);
    expect(Number(await redis.get("search:epoch"))).toBeGreaterThan(epochBefore);

    // A concurrent holder of the lock makes the pass a no-op.
    await redis.set("maintenance:lock", "someone-else", "EX", 60);
    expect(await runMaintenance()).toEqual({
      ran: false,
      expired: 0,
      purged: 0,
      archivesRemoved: 0,
      sharesRemoved: 0,
      orphansRemoved: 0,
    });
    expect(await redis.get("maintenance:lock")).toBe("someone-else");
  });
});
