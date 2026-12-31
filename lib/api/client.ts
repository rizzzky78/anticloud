import "server-only";

import createClient, { type Middleware } from "openapi-fetch";
import { cookies, headers } from "next/headers";

import { CLIENT_IP_HEADER } from "@/lib/client-ip";
import { env } from "@/lib/env";
import { AppError, type AppErrorCode } from "@/lib/result";

import type { paths } from "./schema";

/**
 * Typed client of the Rust API (RUST_MIGRATION.md R12 §1), for RSC pages and server
 * actions only. Requests go straight to `RUST_API_URL` on the private network, carrying the
 * caller's cookie, client address, user agent, host (as `X-Forwarded-Host`, which Rust only
 * matches against the configured origins) and request id, plus the internal secret that exempts
 * server-to-server mutations from the API's CSRF origin check.
 *
 * `schema.d.ts` is generated from `backend/openapi.json`, never edited by hand:
 * `bunx openapi-typescript backend/openapi.json -o lib/api/schema.d.ts`.
 */

/** Every code of `lib/result.ts`; Rust's `ApiErrorBody.code` uses the same set. */
const CODES = new Set<AppErrorCode>([
  "BAD_REQUEST",
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "RATE_LIMITED",
  "READ_ONLY",
  "SCAN_PENDING",
  "INFECTED",
  "INTERNAL",
]);

/** Code for an error response without a JSON body (byte routes answer some with status only). */
const STATUS_CODES: Record<number, AppErrorCode> = {
  400: "BAD_REQUEST",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
  423: "READ_ONLY",
  429: "RATE_LIMITED",
};

/** Request headers of a call answered as for an anonymous visitor, whoever is signed in. */
export const ANONYMOUS = { cookie: "" };

/** Forward the caller's identity and trace headers to Rust. */
const forwardCaller: Middleware = {
  async onRequest({ request }) {
    if (!env.INTERNAL_API_SECRET) {
      throw new Error("INTERNAL_API_SECRET must be set for Next.js to call the Rust API");
    }
    const incoming = await headers();
    const cookie = incoming.get("cookie");
    const clientIp = incoming.get(CLIENT_IP_HEADER);
    /** The address the user is on, so links Rust hands out (share, permanent URL) work from it. */
    const host = incoming.get("x-forwarded-host") ?? incoming.get("host");
    /** Share-link access logs record the visitor's browser, not this server's fetch. */
    const userAgent = incoming.get("user-agent");
    if (cookie && !request.headers.has("cookie")) request.headers.set("cookie", cookie);
    if (clientIp) request.headers.set(CLIENT_IP_HEADER, clientIp);
    if (host) request.headers.set("x-forwarded-host", host);
    if (userAgent) request.headers.set("user-agent", userAgent);
    request.headers.set("x-internal-secret", env.INTERNAL_API_SECRET);
    /**
     * Rust serves `GET /api/files*` and `/api/jobs/*` only to the app's own pages, which browsers
     * label with this header. A page rendered here is one of them, but a server-side fetch has no label.
     */
    request.headers.set("sec-fetch-site", "same-origin");
    request.headers.set("x-request-id", incoming.get("x-request-id") ?? crypto.randomUUID());
    return request;
  },
};

/**
 * Re-issue Rust's `Set-Cookie` headers (file unlock, share-link grant) to the browser with the
 * same attributes. Only server actions and route handlers may set cookies, which is where the
 * endpoints that send them are called from.
 */
const relayCookies: Middleware = {
  async onResponse({ response }) {
    const lines = response.headers.getSetCookie();
    if (lines.length === 0) return undefined;
    const store = await cookies();
    for (const line of lines) {
      const cookie = parseSetCookie(line);
      if (cookie) store.set(cookie.name, cookie.value, cookie.options);
    }
    return undefined;
  },
};

type CookieOptions = {
  path?: string;
  domain?: string;
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "lax" | "strict" | "none";
  partitioned?: boolean;
  priority?: "low" | "medium" | "high";
};

/** One `Set-Cookie` header line as `cookies().set` arguments, or null when malformed. */
export function parseSetCookie(
  line: string,
): { name: string; value: string; options: CookieOptions } | null {
  const [pair, ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const raw = pair.slice(eq + 1).trim();
  /** `cookies().set` percent-encodes the value, so pass it decoded to keep the bytes Rust sent. */
  let value = raw;
  try {
    value = decodeURIComponent(raw);
  } catch {
    /** Not percent-encoded: keep it as sent. */
  }
  const options: CookieOptions = {};
  for (const attribute of attributes) {
    const [key, ...rest] = attribute.trim().split("=");
    const val = rest.join("=").trim();
    switch (key.trim().toLowerCase()) {
      case "path":
        options.path = val;
        break;
      case "domain":
        options.domain = val;
        break;
      case "max-age":
        options.maxAge = Number(val);
        break;
      case "expires":
        options.expires = new Date(val);
        break;
      case "httponly":
        options.httpOnly = true;
        break;
      case "secure":
        options.secure = true;
        break;
      case "samesite":
        options.sameSite = val.toLowerCase() as CookieOptions["sameSite"];
        break;
      case "partitioned":
        options.partitioned = true;
        break;
      case "priority":
        options.priority = val.toLowerCase() as CookieOptions["priority"];
        break;
    }
  }
  return { name, value, options };
}

/** The configured client: `api.GET("/api/v1/files/{id}", { params: { path: { id } } })`. */
export const api = createClient<paths>({ baseUrl: env.RUST_API_URL });
api.use(forwardCaller, relayCookies);

/** Rebuild the thrown `AppError` from Rust's `{ code, message }` body, or from the status alone. */
function toAppError(error: unknown, status: number): AppError {
  const body = error as { code?: unknown; message?: unknown } | null | undefined;
  if (
    typeof body?.code === "string" &&
    CODES.has(body.code as AppErrorCode) &&
    typeof body.message === "string"
  ) {
    return new AppError(body.code as AppErrorCode, body.message);
  }
  return new AppError(STATUS_CODES[status] ?? "INTERNAL", `Rust API answered ${status}`);
}

/**
 * Await an `api.*` call and return its data, or throw the `AppError` the TS code would have
 * thrown (same codes and messages), so `safeAction` keeps producing the same `ActionResult`.
 *
 * @example const file = await call(api.GET("/api/v1/files/{id}", { params: { path: { id } } }));
 */
export async function call<T>(
  request: Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  const { data, error, response } = await request;
  if (!response.ok) throw toAppError(error, response.status);
  return data as T;
}
