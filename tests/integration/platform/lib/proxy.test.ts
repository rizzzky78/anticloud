import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { redis } from "@/lib/redis";

const APP = process.env.APP_URL!;

function req(path: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(new URL(path, APP), { method: init.method ?? "GET", headers: init.headers });
}

describe("proxy.ts", () => {
  it("hides the internal auth bridge without the bearer, whatever the spelling", async () => {
    for (const path of ["/api/internal/auth/x", "/API/Internal/auth/x", "/api/%69nternal/auth/x"]) {
      const res = await proxy(req(path, { method: "POST" }));
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ code: "NOT_FOUND", message: "Not found" });
    }
  });

  it("passes /api/* through untouched: CSRF, the content gate and throttles are the Rust API's", async () => {
    // A cross-origin mutation, file bytes without Fetch Metadata and a token route all pass:
    // under the gateway none of these reach Next.js.
    expect((await proxy(req("/api/x", { method: "POST", headers: { origin: "https://evil.example" } }))).status).toBe(200);
    expect((await proxy(req("/api/files/abc123"))).status).toBe(200);
    expect((await proxy(req("/api/s/some-token"))).status).toBe(200);
    expect((await proxy(req("/api/auth/sign-in/username", { method: "POST" }))).status).toBe(200);
    // The client address is Caddy's: never rewritten here.
    const res = await proxy(req("/api/x", { headers: { "x-client-ip": "10.0.0.9" } }));
    expect(res.headers.get("x-middleware-request-x-client-ip")).toBeNull();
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

  it("counts page requests only: the Rust API counts its own", async () => {
    await redis.del("metrics:http_requests_total");
    await proxy(req("/sign-in"));
    await proxy(req("/api/x"));
    await proxy(req("/_next/static/a.js"));
    await proxy(req("/api/auth/get-session"));
    await new Promise((r) => setTimeout(r, 50));
    expect(await redis.get("metrics:http_requests_total")).toBe("1");
  });
});
