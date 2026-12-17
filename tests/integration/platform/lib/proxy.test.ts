import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { redis } from "@/lib/redis";

const APP = process.env.APP_URL!;
const TRUSTED = new URL(process.env.TRUSTED_ORIGINS!.split(",")[0].trim()).origin;

function req(path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(new URL(path, APP), { method: init.method ?? "GET", headers: init.headers });
}

describe("proxy.ts", () => {
  it("blocks mutating /api calls without a same-app origin", async () => {
    for (const headers of [{}, { origin: "https://evil.example" }]) {
      const res = await proxy(req("/api/files/upload", { method: "POST", headers }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ code: "FORBIDDEN", message: "Cross-origin request blocked" });
    }
    const ok = await proxy(req("/api/files/upload", { method: "POST", headers: { origin: APP } }));
    expect(ok.status).toBe(200);
    // Trusted secondary origin and non-mutating methods pass; /api/auth is Better-Auth's job.
    expect((await proxy(req("/api/x", { method: "DELETE", headers: { origin: TRUSTED } }))).status).toBe(200);
    expect((await proxy(req("/api/x"))).status).toBe(200);
    expect((await proxy(req("/api/auth/sign-in/username", { method: "POST" }))).status).toBe(200);
  });

  it("rate-limits token routes per client address with Retry-After", async () => {
    const headers = { "x-forwarded-for": "192.0.2.77" };
    for (let i = 0; i < 120; i++) {
      expect((await proxy(req("/api/s/some-token", { headers }))).status).not.toBe(429);
    }
    const blocked = await proxy(req("/s/some-token", { headers }));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(await blocked.json()).toEqual({ code: "RATE_LIMITED", message: "Too many requests" });
    // Another address is unaffected.
    expect((await proxy(req("/api/files/p/tok", { headers: { "x-forwarded-for": "192.0.2.78" } }))).status).not.toBe(429);
  });

  it("redirects anonymous page visits: file links to the public viewer, others to sign-in", async () => {
    const file = await proxy(req("/files/abc123"));
    expect(file.status).toBe(307);
    expect(file.headers.get("location")).toBe(`${APP}/public/abc123`);
    const other = await proxy(req("/settings"));
    expect(other.headers.get("location")).toBe(`${APP}/sign-in`);
    const nested = await proxy(req("/files/abc/def"));
    expect(nested.headers.get("location")).toBe(`${APP}/sign-in`);
    for (const open of ["/sign-in", "/sign-up", "/two-factor", "/public", "/public/x", "/s/tok"]) {
      expect((await proxy(req(open))).status, open).toBe(200);
    }
    const withCookie = await proxy(req("/settings", { headers: { cookie: "better-auth.session_token=x" } }));
    expect(withCookie.status).toBe(200);
  });

  it("sets a per-request CSP nonce on pages only", async () => {
    const a = await proxy(req("/sign-in"));
    const b = await proxy(req("/sign-in"));
    const csp = a.headers.get("content-security-policy")!;
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("upgrade-insecure-requests");
    expect(csp).not.toBe(b.headers.get("content-security-policy"));
    expect(a.headers.get("x-middleware-request-x-nonce")).toBeTruthy();

    const https = await proxy(req("/sign-in", { headers: { "x-forwarded-proto": "https" } }));
    expect(https.headers.get("content-security-policy")).toContain("upgrade-insecure-requests");
    expect((await proxy(req("/api/x"))).headers.get("content-security-policy")).toBeNull();
  });

  it("overwrites a client-supplied x-client-ip with the last X-Forwarded-For hop", async () => {
    const res = await proxy(req("/api/x", { headers: { "x-client-ip": "6.6.6.6", "x-forwarded-for": "1.1.1.1, 10.0.0.9" } }));
    expect(res.headers.get("x-middleware-request-x-client-ip")).toBe("10.0.0.9");
    const none = await proxy(req("/api/x"));
    expect(none.headers.get("x-middleware-request-x-client-ip")).toBe("unknown");
  });

  it("serves file bytes only to the app's own pages, also on non-secure origins without Sec-Fetch-*", async () => {
    const path = "/api/files/abc123";
    const status = async (headers: Record<string, string>) => (await proxy(req(path, { headers }))).status;
    // Secure origin: Fetch Metadata decides, Referer is ignored.
    expect(await status({ "sec-fetch-site": "same-origin" })).toBe(200);
    expect(await status({ "sec-fetch-site": "cross-site", referer: `${APP}/files` })).toBe(403);
    // Plain-HTTP intranet: no Sec-Fetch-* sent, Referer decides.
    expect(await status({ referer: `${APP}/files?preview=abc123` })).toBe(200);
    expect(await status({ referer: `${TRUSTED}/files` })).toBe(200);
    expect(await status({ referer: "http://evil.example/page" })).toBe(403);
    expect(await status({ referer: "not a url" })).toBe(403);
    expect(await status({})).toBe(403);
    // A pasted URL lands on the in-app viewer either way.
    for (const headers of [{ "sec-fetch-site": "none", "sec-fetch-dest": "document" }, { accept: "text/html,*/*" }]) {
      const res = await proxy(req(path, { headers }));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe(`${APP}/view/abc123`);
    }
  });

  it("counts requests except assets, metrics and auth", async () => {
    await redis.del("metrics:http_requests_total");
    await proxy(req("/api/x"));
    await proxy(req("/_next/static/a.js"));
    await proxy(req("/api/metrics"));
    await proxy(req("/api/auth/get-session"));
    await new Promise((r) => setTimeout(r, 50));
    expect(await redis.get("metrics:http_requests_total")).toBe("1");
  });
});
