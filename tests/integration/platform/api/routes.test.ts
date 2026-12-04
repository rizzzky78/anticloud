import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { DELETE as avatarDelete, POST as avatarPost } from "@/app/api/account/avatar/route";
import { GET as avatarGet } from "@/app/api/avatars/[userId]/route";
import { GET as metricsGet } from "@/app/api/metrics/route";
import { GET as streamGet } from "@/app/api/notifications/stream/route";
import { GET as autocompleteGet } from "@/app/api/tags/autocomplete/route";
import { addTag } from "@/actions/tags";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { notify } from "@/lib/notify";
import { BUCKET, storage } from "@/lib/storage";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, readJson, requestHeaders, uploadFile } from "../../../helpers";
import { sessionFor } from "../../../helpers/platform-auth";

async function pngBytes(width = 400, height = 300): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 90 } } }).png().toBuffer();
}

function postAvatar(body: Uint8Array | string, type = "image/png", extra: Record<string, string> = {}) {
  const bytes = typeof body === "string" ? Buffer.from(body) : Buffer.from(body);
  return callRoute(avatarPost as never, {
    method: "POST",
    path: "/api/account/avatar",
    body: bytes,
    headers: { "content-type": type, "content-length": String(bytes.byteLength), ...extra },
  });
}

async function objectExists(key: string) {
  return storage.statObject(BUCKET, key).then(() => true, () => false);
}

describe("POST/DELETE /api/account/avatar", () => {
  it("requires a session", async () => {
    actAsAnonymous();
    expect((await postAvatar(await pngBytes())).status).toBe(401);
    expect((await callRoute(avatarDelete as never, { method: "DELETE", path: "/api/account/avatar" })).status).toBe(401);
  });

  it("re-encodes the image to a 256x256 WebP, stores it, updates sessions and audits", async () => {
    const user = await createUser();
    actAs(user);
    const res = await postAvatar(await pngBytes());
    expect(res.status).toBe(200);
    const { image } = await readJson<{ image: string }>(res);
    expect(image).toMatch(new RegExp(`^/api/avatars/${user.id}\\?v=\\d+$`));

    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.image).toBe(image);
    expect(row.avatarKey).toBeTruthy();
    const stat = await storage.statObject(BUCKET, row.avatarKey!);
    expect(stat.metaData["content-type"]).toBe("image/webp");
    expect((await sessionFor(user.cookies))?.user.image).toBe(image);
    expect(await db.auditLog.count({ where: { action: "account.avatar_update", actorId: user.id } })).toBe(1);

    // Served back to any signed-in user as a sanitized WebP.
    const viewer = await createUser();
    actAs(viewer);
    const served = await callRoute(avatarGet as never, { path: image, params: { userId: user.id } });
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/webp");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(served.headers.get("cache-control")).toBe("private, max-age=86400, immutable");
    const meta = await sharp(Buffer.from(await served.arrayBuffer())).metadata();
    expect(meta).toMatchObject({ format: "webp", width: 256, height: 256 });
  });

  it("replacing an avatar removes the previous object", async () => {
    const user = await createUser();
    actAs(user);
    await postAvatar(await pngBytes());
    const first = (await db.user.findUniqueOrThrow({ where: { id: user.id } })).avatarKey!;
    await postAvatar(await pngBytes(50, 50));
    const second = (await db.user.findUniqueOrThrow({ where: { id: user.id } })).avatarKey!;
    expect(second).not.toBe(first);
    expect(await objectExists(first)).toBe(false);
    expect(await objectExists(second)).toBe(true);
  });

  it("rejects unsupported types, empty, oversized and corrupt bodies", async () => {
    const user = await createUser();
    actAs(user);
    const cases: [Response, RegExp][] = [
      [await postAvatar("<svg/>", "image/svg+xml"), /PNG, JPEG/],
      [await postAvatar(await pngBytes(), "text/plain"), /PNG, JPEG/],
      [await postAvatar(new Uint8Array(0)), /empty/],
      [await postAvatar(Buffer.alloc(5 * 1024 * 1024 + 1)), /5 MB/],
      [await postAvatar(await pngBytes(), "image/png", { "content-length": String(6 * 1024 * 1024) }), /5 MB/],
      [await postAvatar("definitely not a png"), /not a valid image/],
    ];
    for (const [res, message] of cases) {
      expect(res.status).toBe(400);
      expect(await readJson(res)).toEqual({ code: "BAD_REQUEST", message: expect.stringMatching(message) });
    }
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id } })).avatarKey).toBeNull();
  });

  it("allows 10 changes per 10 minutes per user", async () => {
    const user = await createUser();
    actAs(user);
    const tiny = await pngBytes(8, 8);
    for (let i = 0; i < 10; i++) expect((await postAvatar(tiny)).status).toBe(200);
    const limited = await postAvatar(tiny);
    expect(limited.status).toBe(429);
    expect(await readJson(limited)).toEqual({ code: "RATE_LIMITED", message: "Too many avatar changes" });
  });

  it("DELETE removes the picture, the object and the session image", async () => {
    const user = await createUser();
    actAs(user);
    await postAvatar(await pngBytes());
    const key = (await db.user.findUniqueOrThrow({ where: { id: user.id } })).avatarKey!;
    const res = await callRoute(avatarDelete as never, { method: "DELETE", path: "/api/account/avatar" });
    expect(res.status).toBe(204);
    const row = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(row.avatarKey).toBeNull();
    expect(row.image).toBeNull();
    expect(await objectExists(key)).toBe(false);
    expect((await sessionFor(user.cookies))?.user.image ?? null).toBeNull();
    expect(await db.auditLog.count({ where: { action: "account.avatar_remove", actorId: user.id } })).toBe(1);
    // Deleting again is fine.
    expect((await callRoute(avatarDelete as never, { method: "DELETE", path: "/api/account/avatar" })).status).toBe(204);
  });
});

describe("GET /api/avatars/[userId]", () => {
  it("requires a session and 404s without an avatar or object", async () => {
    const user = await createUser();
    actAsAnonymous();
    expect((await callRoute(avatarGet as never, { path: `/api/avatars/${user.id}`, params: { userId: user.id } })).status).toBe(401);
    actAs(user);
    expect((await callRoute(avatarGet as never, { path: "/api/avatars/x", params: { userId: user.id } })).status).toBe(404);
    expect((await callRoute(avatarGet as never, { path: "/api/avatars/x", params: { userId: "missing" } })).status).toBe(404);
    await db.user.update({ where: { id: user.id }, data: { avatarKey: "avatars/does-not-exist.webp" } });
    expect((await callRoute(avatarGet as never, { path: "/api/avatars/x", params: { userId: user.id } })).status).toBe(404);
  });
});

describe("GET /api/metrics", () => {
  const auth = { authorization: `Bearer ${process.env.CRON_SECRET}` };

  it("requires the CRON_SECRET bearer token", async () => {
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: process.env.CRON_SECRET! }]) {
      const res = await callRoute(metricsGet as never, { path: "/api/metrics", headers });
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("Unauthorized");
    }
  });

  it("exposes Redis counters and the queue depth in Prometheus format", async () => {
    await redis.mset(
      "metrics:http_requests_total", "42",
      "metrics:http_errors_total", "3",
      "metrics:cache_hits_total", "7",
      "metrics:cache_misses_total", "5",
    );
    await redis.del("metrics:job_failures_total", "job:queue");
    await redis.rpush("job:queue", "a", "b");
    const res = await callRoute(metricsGet as never, { path: "/api/metrics", headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const text = await res.text();
    for (const line of [
      "anticloud_http_requests_total 42",
      "anticloud_http_errors_total 3",
      "anticloud_cache_hits_total 7",
      "anticloud_cache_misses_total 5",
      "anticloud_job_failures_total 0",
      "anticloud_job_queue_depth 2",
      "# TYPE anticloud_job_queue_depth gauge",
    ]) {
      expect(text).toContain(line);
    }
    expect(text.endsWith("\n")).toBe(true);
    await redis.del("job:queue");
  });
});

describe("GET /api/notifications/stream (SSE)", () => {
  function openStream(signal: AbortSignal) {
    const req = new NextRequest(new URL("/api/notifications/stream", process.env.APP_URL), {
      headers: requestHeaders(),
      signal,
    });
    return streamGet(req);
  }

  async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, timeoutMs = 3000) {
    const decoder = new TextDecoder();
    let text = "";
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${needle}; got: ${text}`);
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timed out; got: ${text}`)), left)),
      ]);
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text;
  }

  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    const res = await openStream(new AbortController().signal);
    expect(res.status).toBe(401);
  });

  it("sends a ready event, then the user's notifications, and closes on abort", async () => {
    const user = await createUser();
    const other = await createUser();
    actAs(user);
    const ctrl = new AbortController();
    const res = await openStream(ctrl.signal);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    const reader = res.body!.getReader();
    expect(await readUntil(reader, "event: ready")).toContain("retry: 5000\nevent: ready\ndata: {}\n\n");

    // The process-wide subscriber needs a moment to (p)subscribe on first use.
    let text = "";
    for (let i = 0; i < 20 && !text.includes("hello stream"); i++) {
      await notify([other.id], { type: "JOB", message: "not mine" });
      await notify([user.id], { type: "JOB", message: "hello stream" });
      text += await readUntil(reader, "hello stream", 300).catch((e: Error) => e.message);
    }
    expect(text).toContain('event: notification\ndata: {"type":"JOB","message":"hello stream","fileId":null}');
    expect(text).not.toContain("not mine");

    ctrl.abort();
    const end = await reader.read();
    expect(end.done).toBe(true);
  });

  it("limits stream opens to 30 per minute per user", async () => {
    const user = await createUser();
    actAs(user);
    for (let i = 0; i < 30; i++) {
      const ctrl = new AbortController();
      const res = await openStream(ctrl.signal);
      expect(res.status).toBe(200);
      ctrl.abort();
      await res.body?.cancel().catch(() => {});
    }
    const limited = await openStream(new AbortController().signal);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
  });
});

describe("GET /api/tags/autocomplete", () => {
  it("requires a session and a valid query", async () => {
    actAsAnonymous();
    const anon = await callRoute(autocompleteGet as never, { path: "/api/tags/autocomplete?q=a" });
    expect(anon.status).toBe(401);
    expect((await readJson<{ code: string }>(anon)).code).toBe("UNAUTHORIZED");

    const user = await createUser();
    actAs(user);
    for (const query of ["", "?q=", "?q=%20%20", `?q=${"a".repeat(65)}`, "?q=a&limit=0", "?q=a&limit=51", "?q=a&limit=x"]) {
      const res = await callRoute(autocompleteGet as never, { path: `/api/tags/autocomplete${query}` });
      expect(res.status, query).toBe(400);
      expect((await readJson<{ code: string }>(res)).code).toBe("BAD_REQUEST");
    }
  });

  it("returns readable tags for a case-insensitive prefix, honouring the limit", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const file = await uploadFile({ name: "tagged.txt" });
    for (const t of ["route-alpha", "route-beta", "route-gamma"]) expectOk(await addTag({ fileId: file.id, value: t }));

    const res = await callRoute(autocompleteGet as never, { path: "/api/tags/autocomplete?q=%20ROUTE-&limit=2" });
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ suggestions: ["route-alpha", "route-beta"] });

    const all = await callRoute(autocompleteGet as never, { path: "/api/tags/autocomplete?q=route" });
    expect((await readJson<{ suggestions: string[] }>(all)).suggestions).toHaveLength(3);

    actAs(stranger);
    const none = await callRoute(autocompleteGet as never, { path: "/api/tags/autocomplete?q=route" });
    expect(await readJson(none)).toEqual({ suggestions: [] });
  });
});
