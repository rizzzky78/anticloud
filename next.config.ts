import type { NextConfig } from "next";

/**
 * Security headers sent on every response (pages, route handlers, static
 * assets). The per-request nonce CSP for pages is set in `proxy.ts`; route
 * handlers that serve user content set their own sandbox CSP.
 */
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value:
      "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()",
  },
  // Browsers ignore HSTS on plain-HTTP origins, so the intranet address is unaffected.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  // Pages override this with CSP `frame-ancestors 'none'`; SAMEORIGIN keeps
  // the app's own PDF preview iframes (served from /api) working.
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
];

/**
 * COOP only over HTTPS (the Cloudflare tunnel sets X-Forwarded-Proto). On the
 * plain-HTTP intranet origins browsers ignore it and log a console error on
 * every page load.
 */
const httpsOnlyHeaders = [{ key: "Cross-Origin-Opener-Policy", value: "same-origin" }];

const nextConfig: NextConfig = {
  // Emit a self-contained build (`.next/standalone`) so the Docker runner image
  // can ship just the server + traced dependencies instead of the whole repo.
  output: "standalone",
  // Trace from this project, not a parent folder that happens to hold another
  // lockfile (git worktrees under .claude/worktrees), so server.js always
  // lands at .next/standalone/server.js.
  outputFileTracingRoot: process.cwd(),
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      {
        source: "/:path*",
        has: [{ type: "header", key: "x-forwarded-proto", value: "https" }],
        headers: httpsOnlyHeaders,
      },
      // File names carry the content hash (lib/image-tools/background-model.ts).
      {
        source: "/models/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
    ];
  },
};

export default nextConfig;
