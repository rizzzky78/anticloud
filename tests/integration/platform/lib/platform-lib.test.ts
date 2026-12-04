import { describe, expect, it } from "vitest";
import { recordAudit } from "@/lib/audit";
import { NOTIFY_CHANNEL_PREFIX, notify, notifyFileOwner } from "@/lib/notify";
import { subscribeToUser } from "@/lib/realtime";
import { checkRateLimit, isThrottled, recordFailure } from "@/lib/rate-limit";
import { del, delByPrefix, getJSON, setJSON } from "@/lib/cache";
import { bustTagSuggestions, suggestTags } from "@/lib/tags";
import { getRequestOrigin } from "@/lib/request-origin";
import { CLIENT_IP_HEADER, clientIpFrom, getClientIp } from "@/lib/client-ip";
import { NS, redis, redisKey } from "@/lib/redis";
import { db } from "@/lib/db";
import { addTag } from "@/actions/tags";
import { actAs, actAsAnonymous, createUser, expectOk, setHeader, uploadFile } from "../../../helpers";
import { grantFile } from "../../../helpers/platform-files";

describe("lib/audit recordAudit", () => {
  it("stores explicit fields as given", async () => {
    const user = await createUser();
    const row = await recordAudit({
      actorId: user.id,
      action: "test.explicit",
      targetType: "file",
      targetId: "f1",
      ip: "192.0.2.1",
      metadata: { a: 1 },
    });
    expect(row).toMatchObject({ actorId: user.id, action: "test.explicit", targetType: "file", targetId: "f1", ip: "192.0.2.1", metadata: { a: 1 } });
  });

  it("derives actor and IP from the current request when omitted", async () => {
    const user = await createUser();
    actAs(user);
    setHeader("x-client-ip", "192.0.2.9");
    const row = await recordAudit({ action: "test.derived" });
    expect(row).toMatchObject({ actorId: user.id, ip: "192.0.2.9", targetType: null, targetId: null, metadata: {} });
  });

  it("stores nulls for an anonymous request with an unknown address", async () => {
    actAsAnonymous();
    setHeader("x-client-ip", "");
    const row = await recordAudit({ action: "test.anon" });
    expect(row.actorId).toBeNull();
    expect(row.ip).toBeNull();
  });
});

describe("lib/notify", () => {
  it("persists one deduplicated row per recipient, truncates and publishes", async () => {
    const a = await createUser();
    const b = await createUser();
    const sub = redis.duplicate();
    const got: string[] = [];
    await sub.subscribe(`${NOTIFY_CHANNEL_PREFIX}${a.id}`);
    sub.on("message", (_c, m) => got.push(m));
    try {
      await notify([a.id, a.id, b.id], { type: "JOB", message: "x".repeat(600) });
      await new Promise((r) => setTimeout(r, 100));
    } finally {
      await sub.quit();
    }
    const rows = await db.notification.findMany({ where: { userId: { in: [a.id, b.id] } } });
    expect(rows).toHaveLength(2);
    expect(rows[0].message).toHaveLength(500);
    expect(got).toHaveLength(1);
    expect(JSON.parse(got[0])).toEqual({ type: "JOB", message: "x".repeat(600), fileId: null });
  });

  it("does nothing for an empty recipient list", async () => {
    const before = await db.notification.count();
    await notify([], { type: "JOB", message: "none" });
    expect(await db.notification.count()).toBe(before);
  });

  it("notifyFileOwner tells the owner about others, never about themselves or unowned files", async () => {
    const owner = await createUser();
    const other = await createUser();
    actAs(owner);
    const file = await uploadFile({ name: "owned.txt" });
    await notifyFileOwner(file.id, { id: owner.id, name: "Owner" }, "FILE_UPDATE", (n) => `self ${n}`);
    expect(await db.notification.count({ where: { fileId: file.id } })).toBe(0);
    await notifyFileOwner(file.id, { id: other.id, name: "Other" }, "FILE_UPDATE", (n) => `changed ${n}`);
    expect(await db.notification.findFirstOrThrow({ where: { fileId: file.id } })).toMatchObject({
      userId: owner.id,
      message: "changed owned.txt",
      type: "FILE_UPDATE",
    });
    await db.file.update({ where: { id: file.id }, data: { ownerId: null } });
    await notifyFileOwner(file.id, { id: other.id, name: "Other" }, "FILE_UPDATE", () => "orphan");
    await notifyFileOwner("missing", { id: other.id, name: "Other" }, "FILE_UPDATE", () => "missing");
    expect(await db.notification.count({ where: { fileId: file.id } })).toBe(1);
  });
});

describe("lib/realtime subscribeToUser", () => {
  it("delivers only that user's notifications until unsubscribed", async () => {
    const a = await createUser();
    const b = await createUser();
    const received: string[] = [];
    const unsubscribe = subscribeToUser(a.id, (p) => received.push(p));
    const throwing = subscribeToUser(a.id, () => {
      throw new Error("broken stream");
    });
    // Wait for the pattern subscription to be live.
    for (let i = 0; i < 50 && received.length === 0; i++) {
      await redis.publish(`${NOTIFY_CHANNEL_PREFIX}${a.id}`, "probe");
      await new Promise((r) => setTimeout(r, 20));
    }
    received.length = 0;
    await notify([a.id], { type: "SHARE", message: "for a" });
    await notify([b.id], { type: "SHARE", message: "for b" });
    await new Promise((r) => setTimeout(r, 100));
    expect(received.map((p) => JSON.parse(p).message)).toEqual(["for a"]);

    unsubscribe();
    throwing();
    await notify([a.id], { type: "SHARE", message: "after" });
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toHaveLength(1);
    unsubscribe(); // idempotent
  });
});

describe("lib/rate-limit", () => {
  it("checkRateLimit allows up to max in the window and reports remaining", async () => {
    const key = `test-limit-${Math.random()}`;
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await checkRateLimit(key, 3, 30));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(results.map((r) => r.remaining)).toEqual([2, 1, 0, 0]);
    expect(results[0].resetIn).toBe(30);
    const ttl = await redis.pttl(redisKey(NS.ratelimit, key));
    expect(ttl).toBeGreaterThan(30_000);
    expect(ttl).toBeLessThanOrEqual(60_000);
  });

  it("checkRateLimit slides: entries older than the window are pruned", async () => {
    const key = `test-slide-${Math.random()}`;
    await redis.zadd(redisKey(NS.ratelimit, key), Date.now() - 5_000, "old-1", Date.now() - 5_000, "old-2");
    expect((await checkRateLimit(key, 1, 2)).allowed).toBe(true);
  });

  it("isThrottled only peeks; recordFailure counts with a window TTL", async () => {
    const key = `test-fail-${Math.random()}`;
    expect(await isThrottled(key, 2, 60)).toBe(false);
    expect(await isThrottled(key, 2, 60)).toBe(false);
    await recordFailure(key, 60);
    expect(await isThrottled(key, 2, 60)).toBe(false);
    await recordFailure(key, 60);
    expect(await isThrottled(key, 2, 60)).toBe(true);
    expect(await redis.pttl(redisKey(NS.ratelimit, key))).toBeLessThanOrEqual(60_000);
    // Failures outside the window no longer count.
    await redis.del(redisKey(NS.ratelimit, key));
    await redis.zadd(redisKey(NS.ratelimit, key), Date.now() - 120_000, "a", Date.now() - 120_000, "b");
    expect(await isThrottled(key, 2, 60)).toBe(false);
  });
});

describe("lib/cache", () => {
  it("round-trips JSON with and without TTL and counts hits/misses", async () => {
    await redis.del("metrics:cache_hits_total", "metrics:cache_misses_total");
    expect(await getJSON("cache:test:missing")).toBeNull();
    await setJSON("cache:test:a", { n: 1, s: "x" });
    await setJSON("cache:test:b", [1, 2], 60);
    expect(await getJSON("cache:test:a")).toEqual({ n: 1, s: "x" });
    expect(await getJSON("cache:test:b")).toEqual([1, 2]);
    expect(await redis.ttl("cache:test:a")).toBe(-1);
    expect(await redis.ttl("cache:test:b")).toBeGreaterThan(0);
    await setJSON("cache:test:c", 1, 0);
    expect(await redis.ttl("cache:test:c")).toBe(-1);
    await new Promise((r) => setTimeout(r, 30));
    expect(await redis.get("metrics:cache_hits_total")).toBe("2");
    expect(await redis.get("metrics:cache_misses_total")).toBe("1");
  });

  it("returns null for unparseable data", async () => {
    await redis.set("cache:test:bad", "{not json");
    expect(await getJSON("cache:test:bad")).toBeNull();
  });

  it("del removes exact keys; delByPrefix removes a namespace across scan pages", async () => {
    expect(await del()).toBe(0);
    await setJSON("cache:del:1", 1);
    expect(await del("cache:del:1", "cache:del:none")).toBe(1);
    await Promise.all(Array.from({ length: 250 }, (_, i) => redis.set(`cache:pfx:${i}`, "1")));
    await redis.set("cache:other", "1");
    expect(await delByPrefix("cache:pfx:")).toBe(250);
    expect(await redis.exists("cache:other")).toBe(1);
    expect(await delByPrefix("cache:pfx:")).toBe(0);
  });
});

describe("lib/tags suggestTags", () => {
  it("suggests only tags on readable files, ranked by use, with literal prefixes", async () => {
    const owner = await createUser();
    const reader = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const a = await uploadFile({ name: "a.txt" });
    const b = await uploadFile({ name: "b.txt" });
    const secret = await uploadFile({ name: "s.txt" });
    for (const [file, tag] of [
      [a.id, "proj-alpha"], [b.id, "proj-alpha"], [b.id, "proj-beta"], [secret.id, "proj-secret"], [a.id, "pro_x"],
    ] as const) {
      expectOk(await addTag({ fileId: file, value: tag }));
    }
    await grantFile(a.id, reader.id, "VIEWER");
    await grantFile(b.id, reader.id, "VIEWER");

    const r = { id: reader.id, role: "VIEWER" };
    expect(await suggestTags(r, "proj", 10)).toEqual(["proj-alpha", "proj-beta"]);
    expect(await suggestTags(r, "proj", 1)).toEqual(["proj-alpha"]);
    expect(await suggestTags({ id: owner.id, role: "VIEWER" }, "proj", 10)).toEqual(["proj-alpha", "proj-beta", "proj-secret"]);
    expect(await suggestTags({ id: stranger.id, role: "VIEWER" }, "proj", 10)).toEqual([]);
    // "_" is literal, not a LIKE wildcard.
    expect(await suggestTags({ id: owner.id, role: "VIEWER" }, "pro_", 10)).toEqual(["pro_x"]);
  });

  it("caches per user and prefix until the epoch is bumped", async () => {
    const owner = await createUser();
    actAs(owner);
    const f = await uploadFile({ name: "c.txt" });
    expectOk(await addTag({ fileId: f.id, value: "cachetag-one" }));
    const u = { id: owner.id, role: "VIEWER" };
    expect(await suggestTags(u, "cachetag", 10)).toEqual(["cachetag-one"]);
    // Written straight to the DB: not visible until the epoch moves.
    const tag = await db.tag.create({ data: { value: "cachetag-two" } });
    await db.fileTag.create({ data: { fileId: f.id, tagId: tag.id } });
    expect(await suggestTags(u, "cachetag", 10)).toEqual(["cachetag-one"]);
    await bustTagSuggestions();
    expect(await suggestTags(u, "cachetag", 10)).toEqual(["cachetag-one", "cachetag-two"]);
  });
});

describe("lib/request-origin + lib/client-ip + lib/redis keys", () => {
  it("resolves the configured origin the request arrived on, never echoing unknown hosts", async () => {
    actAsAnonymous();
    expect(await getRequestOrigin()).toBe(process.env.APP_URL);
    const trusted = new URL(process.env.TRUSTED_ORIGINS!.split(",")[0].trim());
    setHeader("host", trusted.host);
    expect(await getRequestOrigin()).toBe(trusted.origin);
    setHeader("x-forwarded-host", `${new URL(process.env.APP_URL!).host.toUpperCase()}, evil.example`);
    expect(await getRequestOrigin()).toBe(process.env.APP_URL);
    setHeader("x-forwarded-host", "evil.example");
    expect(await getRequestOrigin()).toBe(process.env.APP_URL);
  });

  it("reads the trusted client address header", async () => {
    expect(CLIENT_IP_HEADER).toBe("x-client-ip");
    expect(clientIpFrom(new Headers({ "x-client-ip": "192.0.2.5", "x-forwarded-for": "6.6.6.6" }))).toBe("192.0.2.5");
    expect(clientIpFrom(new Headers())).toBe("unknown");
    actAsAnonymous();
    setHeader("x-client-ip", "192.0.2.6");
    expect(await getClientIp()).toBe("192.0.2.6");
  });

  it("builds namespaced keys", () => {
    expect(redisKey(NS.perm, "u1", "f1")).toBe("perm:u1:f1");
    expect(redisKey(NS.ratelimit, "x", 3)).toBe("ratelimit:x:3");
    expect(redisKey(NS.tags)).toBe("tags");
    expect(Object.values(NS).sort()).toEqual(
      ["filemeta", "folders", "job", "perm", "ratelimit", "search", "session", "tags", "usage"],
    );
  });
});
