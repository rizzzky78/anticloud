import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { redis } from '@/lib/redis';
import { env } from '@/lib/env';
import { hasBearerSecret } from '@/lib/secure-compare';

function getSessionCookie(request: NextRequest) {
  // Better-Auth uses the __Secure- prefix only when served over HTTPS.
  return request.cookies.get("better-auth.session_token") ||
         request.cookies.get("__Secure-better-auth.session_token");
}

/**
 * The internal auth bridge (`/api/internal` and below, RUST_MIGRATION.md R2.2).
 * Matched on the decoded, lower-cased path so an encoded or re-cased spelling
 * cannot slip past the bearer gate.
 */
function isInternalPath(pathname: string): boolean {
  let path = pathname;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    /** Malformed escapes: match the raw path. */
  }
  path = path.toLowerCase();
  return path === '/api/internal' || path.startsWith('/api/internal/');
}

function isHttps(request: NextRequest): boolean {
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  return (proto ?? request.nextUrl.protocol.replace(':', '')) === 'https';
}

function contentSecurityPolicy(nonce: string, https: boolean): string {
  const dev = env.NODE_ENV === 'development';
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ''}`,
    // ponytail: inline styles stay allowed — Radix, sonner and recharts write
    // style attributes during SSR. Script execution is what the nonce locks down.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self'${dev ? ' ws: wss:' : ''}`,
    "frame-src 'self'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Only over HTTPS: the intranet origin is plain HTTP.
    ...(https ? ['upgrade-insecure-requests'] : []),
  ].join('; ');
}

/**
 * Root proxy (RUST_MIGRATION.md R12.4): internal-bridge bearer gate, optimistic
 * auth redirect for pages, a CSP nonce per page and page request counting.
 *
 * Everything else moved to the Rust API, which the gateway (docker/caddy/Caddyfile)
 * sends every `/api/*` path except `/api/auth/*` to: the CSRF origin check, the
 * app-only content gate, the token-route throttle and API request counting. Only
 * `/api/auth/*` (Better-Auth) and the internal bridge still reach Next.js there.
 *
 * `X-Client-IP` passes through untouched: Caddy overwrites it on every request.
 *
 * Next.js 16 runs the proxy on the Node.js runtime, so the shared Redis client
 * is used directly (fire-and-forget). Errors are counted in
 * `instrumentation.ts#onRequestError`.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Internal auth bridge: called only by the Rust API with the shared bearer.
  // Without it (or while INTERNAL_API_SECRET is unset) the routes do not exist
  // to the caller. Defence in depth: Caddy already answers 404 from outside
  // and each route re-checks the bearer.
  if (isInternalPath(pathname) && !(env.INTERNAL_API_SECRET && hasBearerSecret(request, env.INTERNAL_API_SECRET))) {
    return Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
  }

  const isNextAsset = pathname.startsWith('/_next') || pathname.startsWith('/static') || pathname.includes('.');
  const isApi = pathname.startsWith('/api/');
  if (isApi || isNextAsset) {
    return NextResponse.next();
  }

  // The Rust API counts its own requests into the same counter.
  redis.incr("metrics:http_requests_total").catch(() => {});

  const isAuthPage = pathname === '/sign-in' || pathname === '/sign-up' || pathname === '/two-factor';
  // Share-link landing pages and the anonymous browser need no session.
  const isPublicPage =
    pathname.startsWith('/s/') || pathname === '/public' || pathname.startsWith('/public/');

  if (!isAuthPage && !isPublicPage && !getSessionCookie(request)) {
    // A file link opened without a session goes to the public viewer, which
    // serves it if the file is PUBLIC.
    const fileMatch = /^\/files\/([^/]+)$/.exec(pathname);
    const target = fileMatch ? `/public/${fileMatch[1]}` : '/sign-in';
    return NextResponse.redirect(new URL(target, request.url));
  }

  // Pages: fresh nonce per request. Next.js reads it from the request CSP
  // header and stamps it on its own scripts (pages render dynamically).
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(nonce, isHttps(request));
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

/**
 * Upload routes need no exclusion any more: they are Rust routes behind the
 * gateway and never reach Next.js.
 */
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
