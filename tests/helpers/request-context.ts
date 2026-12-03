/**
 * The "current request" seen by `next/headers` while a test runs outside the
 * Next.js runtime. Server actions and route handlers call `headers()` /
 * `cookies()`; tests/setup/next-mocks.ts routes those calls here.
 *
 * The cookie jar is mutable: a server action that sets a cookie (share-link
 * unlock, file password) makes it visible to the next call, exactly like a
 * browser would.
 */
export interface RequestState {
  headers: Headers;
  cookies: Map<string, string>;
}

const DEFAULT_IP = "203.0.113.10";

function fresh(): RequestState {
  const appUrl = new URL(process.env.APP_URL ?? "http://localhost:3100");
  return {
    headers: new Headers({
      host: appUrl.host,
      origin: appUrl.origin,
      "user-agent": "vitest",
      "x-forwarded-for": DEFAULT_IP,
      "x-client-ip": DEFAULT_IP,
    }),
    cookies: new Map(),
  };
}

let current: RequestState = fresh();

export function getRequestState(): RequestState {
  return current;
}

/** Forget every header and cookie (anonymous visitor). */
export function resetRequest(): void {
  current = fresh();
}

/** Replace the cookie jar with the given cookies (e.g. a session). */
export function setCookies(cookies: Record<string, string>): void {
  current.cookies = new Map(Object.entries(cookies));
}

export function setHeader(name: string, value: string): void {
  current.headers.set(name, value);
}

/** `cookie:` header value built from the jar. */
export function cookieHeader(): string {
  return [...current.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** Full header set (including `cookie`) for a Request built by a test. */
export function requestHeaders(extra?: HeadersInit): Headers {
  const h = new Headers(current.headers);
  const cookie = cookieHeader();
  if (cookie) h.set("cookie", cookie);
  if (extra) new Headers(extra).forEach((v, k) => h.set(k, v));
  return h;
}

/** Store cookies from `set-cookie` response headers into the jar. */
export function absorbSetCookie(headers: Headers): void {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    const expired = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === "";
    if (expired) current.cookies.delete(name);
    else current.cookies.set(name, value);
  }
}

/** Run `fn` with a temporarily different request, then restore the previous one. */
export async function withRequest<T>(state: Partial<RequestState>, fn: () => Promise<T>): Promise<T> {
  const prev = current;
  current = { ...fresh(), ...state };
  try {
    return await fn();
  } finally {
    current = prev;
  }
}
