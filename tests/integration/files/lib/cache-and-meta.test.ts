import { describe, expect, it } from "vitest";
import { del, delByPrefix, getJSON, setJSON } from "@/lib/cache";
import { bustFileMeta, getFileMeta } from "@/lib/file-meta";
import { db } from "@/lib/db";
import { redis, redisKey, NS } from "@/lib/redis";
import { actAs, createUser, uploadFile } from "../../../helpers";

describe("lib/cache", () => {
  it("round-trips JSON and counts hits and misses", async () => {
    const key = redisKey(NS.tags, "cache-test", "roundtrip");
    const misses = Number((await redis.get("metrics:cache_misses_total")) ?? 0);
    expect(await getJSON(key)).toBeNull();

    await setJSON(key, { a: 1, list: ["x"] });
    expect(await getJSON<{ a: number; list: string[] }>(key)).toEqual({ a: 1, list: ["x"] });
    expect(await redis.ttl(key)).toBe(-1);

    // Metric counters are fire-and-forget; give them a tick.
    await new Promise((r) => setTimeout(r, 50));
    expect(Number(await redis.get("metrics:cache_misses_total"))).toBeGreaterThanOrEqual(misses + 1);
    expect(Number(await redis.get("metrics:cache_hits_total"))).toBeGreaterThanOrEqual(1);
  });

  it("applies a TTL only when positive", async () => {
    const withTtl = redisKey(NS.tags, "cache-test", "ttl");
    const zeroTtl = redisKey(NS.tags, "cache-test", "zero");
    await setJSON(withTtl, 1, 30);
    await setJSON(zeroTtl, 1, 0);
    const ttl = await redis.ttl(withTtl);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
    expect(await redis.ttl(zeroTtl)).toBe(-1);
  });

  it("returns null for unparseable data", async () => {
    const key = redisKey(NS.tags, "cache-test", "garbage");
    await redis.set(key, "{not json");
    expect(await getJSON(key)).toBeNull();
  });

  it("del removes exact keys and reports the count", async () => {
    const a = redisKey(NS.tags, "cache-test", "del-a");
    const b = redisKey(NS.tags, "cache-test", "del-b");
    await setJSON(a, 1);
    await setJSON(b, 2);
    expect(await del()).toBe(0);
    expect(await del(a, b, redisKey(NS.tags, "missing"))).toBe(2);
    expect(await redis.exists(a, b)).toBe(0);
  });

  it("delByPrefix removes only keys under the prefix, across SCAN pages", async () => {
    const prefix = redisKey(NS.search, "prefix-test", "");
    const keep = redisKey(NS.search, "prefix-keep");
    for (let i = 0; i < 250; i++) await redis.set(`${prefix}${i}`, "1");
    await redis.set(keep, "1");

    expect(await delByPrefix(prefix)).toBe(250);
    expect(await redis.exists(keep)).toBe(1);
    expect(await delByPrefix(prefix)).toBe(0);
  });
});

describe("lib/file-meta", () => {
  it("caches a file's metadata in Redis and serves the cached copy until busted", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "meta.txt", content: "12345", password: "s3cret" });
    const key = redisKey(NS.filemeta, id);
    await redis.del(key);

    const meta = await getFileMeta(id);
    expect(meta).toMatchObject({
      id,
      ownerId: owner.id,
      displayName: "meta.txt",
      size: "5",
      version: 1,
      visibility: "PRIVATE",
      folderPath: "/",
      hasPassword: true,
      expiresAt: null,
      deletedAt: null,
    });
    expect(meta).not.toHaveProperty("accessPasswordHash");
    expect(JSON.parse((await redis.get(key))!)).toEqual(meta);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300);

    // A direct DB write is invisible until the entry is busted.
    await db.file.update({ where: { id }, data: { displayName: "renamed.txt" } });
    expect((await getFileMeta(id))?.displayName).toBe("meta.txt");
    await bustFileMeta(id);
    expect(await redis.exists(key)).toBe(0);
    expect((await getFileMeta(id))?.displayName).toBe("renamed.txt");
  });

  it("returns null (and caches nothing) for missing, soft-deleted and expired files", async () => {
    const owner = await createUser();
    actAs(owner);
    expect(await getFileMeta("does-not-exist")).toBeNull();

    const trashed = await uploadFile({ name: "trashed.txt" });
    await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    await bustFileMeta(trashed.id);
    expect(await getFileMeta(trashed.id)).toBeNull();
    expect(await redis.exists(redisKey(NS.filemeta, trashed.id))).toBe(0);

    const expired = await uploadFile({ name: "expired.txt" });
    await db.file.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await bustFileMeta(expired.id);
    expect(await getFileMeta(expired.id)).toBeNull();
  });

  it("serialises a future expiry as ISO", async () => {
    const owner = await createUser();
    actAs(owner);
    const expiresAt = new Date(Date.now() + 3_600_000);
    const { id } = await uploadFile({ name: "ttl.txt", expiresAt });
    expect((await getFileMeta(id))?.expiresAt).toBe(expiresAt.toISOString());
  });
});
