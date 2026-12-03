import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { redis, redisKey, NS } from "@/lib/redis";
import {
  assertWithinQuota,
  bustStorageUsage,
  effectiveQuota,
  getQuotaStatus,
  getStorageUsage,
  usageByCategory,
  usageByOwner,
} from "@/lib/quota";
import { buildObjectKey, putObject } from "@/lib/storage";
import { AppError } from "@/lib/result";
import { actAs, createUser, uploadFile } from "../../../helpers";

const MIB = BigInt(1024 * 1024);

/** Snapshot a historical version row (real object) for usage accounting. */
async function addVersion(fileId: string, bytes: number) {
  const { key } = buildObjectKey();
  await putObject(key, Buffer.alloc(bytes, 1));
  await db.fileVersion.create({
    data: { fileId, version: 0, objectKey: key, mimeType: "text/plain", size: BigInt(bytes), uploadedAt: new Date() },
  });
}

describe("lib/quota", () => {
  it("splits usage into live, trash and versions", async () => {
    const owner = await createUser();
    actAs(owner);
    const live = await uploadFile({ content: "a".repeat(10) });
    const trashed = await uploadFile({ content: "b".repeat(20) });
    await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    await addVersion(live.id, 7);
    await bustStorageUsage([owner.id]);

    expect(await getStorageUsage(owner.id)).toEqual({
      live: BigInt(10),
      trash: BigInt(20),
      versions: BigInt(7),
      total: BigInt(37),
    });
  });

  it("caches usage for 60s and recomputes after bustStorageUsage", async () => {
    const owner = await createUser();
    actAs(owner);
    await uploadFile({ content: "x".repeat(4) });
    const key = redisKey(NS.usage, owner.id);

    expect((await getStorageUsage(owner.id)).total).toBe(BigInt(4));
    expect(JSON.parse((await redis.get(key))!)).toEqual({ live: "4", trash: "0", versions: "0" });
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);

    // A row written behind the cache's back stays invisible until busted.
    const extra = await db.file.findFirstOrThrow({ where: { ownerId: owner.id } });
    await db.file.update({ where: { id: extra.id }, data: { size: BigInt(100) } });
    expect((await getStorageUsage(owner.id)).total).toBe(BigInt(4));

    await bustStorageUsage([owner.id, null, owner.id]);
    expect(await redis.exists(key)).toBe(0);
    expect((await getStorageUsage(owner.id)).total).toBe(BigInt(100));
  });

  it("bustStorageUsage tolerates an empty / all-null list", async () => {
    await expect(bustStorageUsage([])).resolves.toBeUndefined();
    await expect(bustStorageUsage([null, null])).resolves.toBeUndefined();
  });

  it("effectiveQuota: superadmin unlimited, explicit quota, 0 = unlimited, default fallback", () => {
    expect(effectiveQuota({ role: "SUPERADMIN", storageQuota: BigInt(5) })).toBeNull();
    expect(effectiveQuota({ role: "VIEWER", storageQuota: BigInt(5) })).toBe(BigInt(5));
    expect(effectiveQuota({ role: "VIEWER", storageQuota: BigInt(0) })).toBeNull();
    // .env.test sets DEFAULT_STORAGE_QUOTA_MB=0 → unlimited.
    expect(effectiveQuota({ role: "ADMIN", storageQuota: null })).toBeNull();
  });

  it("getQuotaStatus reports usage plus the effective quota; unknown users are NOT_FOUND", async () => {
    const owner = await createUser();
    await db.user.update({ where: { id: owner.id }, data: { storageQuota: MIB } });
    actAs(owner);
    await uploadFile({ content: "q".repeat(3) });

    const status = await getQuotaStatus(owner.id);
    expect(status.quota).toBe(MIB);
    expect(status.live).toBe(BigInt(3));

    await expect(getQuotaStatus("missing-user")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("assertWithinQuota allows up to the limit and rejects beyond it with the free space", async () => {
    const owner = await createUser();
    await db.user.update({ where: { id: owner.id }, data: { storageQuota: BigInt(100) } });
    actAs(owner);
    await uploadFile({ content: "z".repeat(40) });
    await bustStorageUsage([owner.id]);

    await expect(assertWithinQuota(owner.id, BigInt(60))).resolves.toBeUndefined();
    const err = await assertWithinQuota(owner.id, BigInt(61)).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("BAD_REQUEST");
    expect(err.message).toMatch(/^Storage quota exceeded: 0\.0 MB free of 0\.0 MB/);

    // Unowned files and unlimited users always pass.
    await expect(assertWithinQuota(null, BigInt(10) ** BigInt(15))).resolves.toBeUndefined();
    await db.user.update({ where: { id: owner.id }, data: { storageQuota: BigInt(0) } });
    await expect(assertWithinQuota(owner.id, BigInt(10) ** BigInt(15))).resolves.toBeUndefined();
  });

  it("assertWithinQuota reports zero free space when already over quota", async () => {
    const owner = await createUser();
    actAs(owner);
    await uploadFile({ content: "o".repeat(50) });
    await db.user.update({ where: { id: owner.id }, data: { storageQuota: BigInt(10) } });
    await bustStorageUsage([owner.id]);
    await expect(assertWithinQuota(owner.id, BigInt(1))).rejects.toThrow(/0\.0 MB free/);
  });

  it("usageByCategory groups live files by broad type, per owner or system-wide", async () => {
    const a = await createUser();
    const b = await createUser();
    actAs(a);
    await uploadFile({ name: "doc.txt", content: "t".repeat(5), mimeType: "text/plain" });
    await uploadFile({ name: "clip.mp4", content: "v".repeat(8), mimeType: "video/mp4" });
    await uploadFile({ name: "a.zip", content: "zz", mimeType: "application/zip" });
    await uploadFile({ name: "x.bin", content: "?", mimeType: "application/x-custom" });
    const gone = await uploadFile({ name: "gone.mp3", content: "m".repeat(9), mimeType: "audio/mpeg" });
    await db.file.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    actAs(b);
    await uploadFile({ name: "song.mp3", content: "s".repeat(6), mimeType: "audio/mpeg" });

    const mine = await usageByCategory(a.id);
    expect(mine).toEqual([
      { category: "Videos", files: 1, bytes: BigInt(8) },
      { category: "Documents", files: 1, bytes: BigInt(5) },
      { category: "Archives", files: 1, bytes: BigInt(2) },
      { category: "Other", files: 1, bytes: BigInt(1) },
    ]);
    const all = await usageByCategory(null);
    expect(all.find((c) => c.category === "Audio")).toEqual({ category: "Audio", files: 1, bytes: BigInt(6) });
  });

  it("usageByOwner sums files (incl. trash) and versions per owner", async () => {
    const owner = await createUser();
    actAs(owner);
    const f = await uploadFile({ content: "1234" });
    const t = await uploadFile({ content: "12" });
    await db.file.update({ where: { id: t.id }, data: { deletedAt: new Date() } });
    await addVersion(f.id, 3);
    expect((await usageByOwner()).get(owner.id)).toBe(BigInt(9));
  });
});
