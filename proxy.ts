import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { redis } from '@/lib/redis';
import { env, appOrigins } from '@/lib/env';
import { TOKEN_ROUTE_RATE_LIMIT, checkRateLimit, tokenRouteRateKey } from '@/lib/rate-limit';
import { CLIENT_IP_HEADER, resolveClientIp } from '@/lib/client-ip';
import { hasBearerSecret } from '@/lib/secure-compare';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);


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

/**
 * Whether a request was made by one of the app's own pages. Browsers label it
 * with Sec-Fetch-Site, but only on secure origins: over the plain-HTTP
 * intranet URL the header is absent, so fall back to the Referer, which
 * same-origin requests carry under our strict-origin-when-cross-origin policy.
 * A pasted URL has neither; another site's page has a foreign Referer.
 */
function isFromAppPage(request: NextRequest): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site) return site === 'same-origin';
  const referer = request.headers.get('referer');
  if (!referer || !URL.canParse(referer)) return false;
  return appOrigins.includes(new URL(referer).origin);
}

/** A top-level navigation (tab, pasted URL), including on non-secure origins without Sec-Fetch-Dest. */
function isDocumentNavigation(request: NextRequest): boolean {
  const dest = request.headers.get('sec-fetch-dest');
  if (dest) return dest === 'document';
  return request.headers.get('accept')?.includes('text/html') ?? false;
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

function jsonError(code: string, message: string, status: number, headers?: HeadersInit) {
  return Response.json({ code, message }, { status, headers });
}

/**
 * Root proxy: security headers, CSRF origin check, token-route throttling,
 * internal-bridge bearer gate, optimistic auth redirect for pages and request
 * counting.
 *
 * Next.js 16 runs the proxy on the Node.js runtime, so the shared Redis client
 * is used directly (fire-and-forget) instead of a loopback HTTP call per
 * request. Errors are counted in `instrumentation.ts#onRequestError`.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Internal auth bridge: called only by the Rust API with the shared bearer.
  // Without it (or while INTERNAL_API_SECRET is unset) the routes do not exist
  // to the caller. Defence in depth: Caddy already answers 404 from outside
  // and each route re-checks the bearer.
  const isInternal = isInternalPath(pathname);
  if (isInternal && !(env.INTERNAL_API_SECRET && hasBearerSecret(request, env.INTERNAL_API_SECRET))) {
    return jsonError('NOT_FOUND', 'Not found', 404);
  }

  const isNextAsset = pathname.startsWith('/_next') || pathname.startsWith('/static') || pathname.includes('.');
  const isMetrics = pathname === '/api/metrics';
  const isApiAuth = pathname.startsWith('/api/auth');
  const isAuthPage = pathname === '/sign-in' || pathname === '/sign-up' || pathname === '/two-factor';
  // Share-link landing pages and the anonymous browser need no session.
  const isPublicPage =
    pathname.startsWith('/s/') || pathname === '/public' || pathname.startsWith('/public/');
  const isApi = pathname.startsWith('/api/');
  // Authenticated file bytes (detail previews, downloads, versions, job
  // outputs). Public permanent URLs (/api/files/p/) are excluded on purpose.
  const isAppOnlyContent =
    pathname === '/api/files' ||
    (pathname.startsWith('/api/files/') && !pathname.startsWith('/api/files/p/')) ||
    pathname.startsWith('/api/jobs/');
  const isTokenRoute =
    pathname.startsWith('/s/') || pathname.startsWith('/api/s/') || pathname.startsWith('/api/files/p/');

  if (!isNextAsset && !isMetrics && !isApiAuth) {
    redis.incr("metrics:http_requests_total").catch(() => {});
  }

  // A single trusted client-IP header for rate limiting and audit (also read
  // by Better-Auth). Any client-supplied value is overwritten here.
  const clientIp = resolveClientIp(request.headers);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(CLIENT_IP_HEADER, clientIp);

  // CSRF: state-changing route handlers only accept same-app origins. Server
  // actions are origin-checked by Next.js; /api/auth by Better-Auth; the
  // internal bridge by its bearer secret (server-to-server, no Origin).
  if (isApi && !isApiAuth && !isInternal && MUTATING_METHODS.has(request.method)) {
    const origin = request.headers.get('origin');
    if (!origin || !appOrigins.includes(origin)) {
      return jsonError('FORBIDDEN', 'Cross-origin request blocked', 403);
    }
  }

  // App-only content: browsers label every request with Sec-Fetch-Site. Only
  // requests made by the app's own pages ("same-origin": previews, players,
  // download links) are served. A pasted URL ("none"), another site
  // embedding or linking it ("cross-site"/"same-site") and non-browser
  // clients (no header) are refused, even with a valid session cookie.
  if (isAppOnlyContent && (request.method === 'GET' || request.method === 'HEAD')) {
    if (!isFromAppPage(request)) {
      // A top-level tab on a file's bytes (the browser's own "Open video/image
      // in new tab", a pasted URL) lands on the gated in-app viewer instead of
      // an error. The bytes themselves stay app-only.
      const fileId = /^\/api\/files\/([^/]+)$/.exec(pathname)?.[1];
      if (fileId && isDocumentNavigation(request)) {
        return NextResponse.redirect(new URL(`/view/${fileId}`, request.url), 303);
      }
      return jsonError('FORBIDDEN', 'Files can only be opened from inside Anticloud', 403, {
        'Cache-Control': 'no-store',
      });
    }
    const response = NextResponse.next({ request: { headers: requestHeaders } });
    // Defense in depth for browsers that ignore the check above.
    response.headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    return response;
  }

  // Bearer-token routes are unauthenticated: throttle per client address.
  // Fails open — a Redis outage must not take shared links down.
  if (isTokenRoute) {
    const limit = await checkRateLimit(tokenRouteRateKey(clientIp), TOKEN_ROUTE_RATE_LIMIT.max, TOKEN_ROUTE_RATE_LIMIT.windowSeconds)
      .catch(() => null);
    if (limit && !limit.allowed) {
      return jsonError('RATE_LIMITED', 'Too many requests', 429, { 'Retry-After': String(limit.resetIn) });
    }
  }

  if (!isApi && !isAuthPage && !isPublicPage && !isNextAsset && !getSessionCookie(request)) {
    // A file link opened without a session goes to the public viewer, which
    // serves it if the file is PUBLIC.
    const fileMatch = /^\/files\/([^/]+)$/.exec(pathname);
    const target = fileMatch ? `/public/${fileMatch[1]}` : '/sign-in';
    return NextResponse.redirect(new URL(target, request.url));
  }

  if (isApi || isNextAsset) {
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // Pages: fresh nonce per request. Next.js reads it from the request CSP
  // header and stamps it on its own scripts (pages render dynamically).
  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const csp = contentSecurityPolicy(nonce, isHttps(request));
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

/**
 * Streaming upload routes are excluded: whenever the proxy matches a request
 * with a body, Next.js buffers that body in memory and truncates it at
 * `proxyClientMaxBodySize` (10 MB), so every larger upload failed as
 * "incomplete". Those routes run the CSRF origin check and trusted client-IP
 * resolution themselves (`lib/request-origin#crossOriginRejection`,
 * `lib/client-ip#resolveClientIp`); the share upload also applies the
 * token-route throttle.
 */
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|api/files/upload|api/files/[^/]+/replace|api/s/[^/]+/upload).*)",
  ],
};
