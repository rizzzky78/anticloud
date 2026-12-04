import { createHmac } from "node:crypto";
import { GET as authGet, POST as authPost } from "@/app/api/auth/[...all]/route";
import { absorbSetCookie, getRequestState, setHeader } from "./request-context";
import { callRoute } from "./routes";

/**
 * Helpers for driving Better-Auth through the REAL `/api/auth/[...all]`
 * route handler, the way a browser does: JSON bodies, cookies carried in the
 * current request jar (see request-context.ts) and absorbed from responses.
 */

export interface AuthCallOptions {
  /** Keep `set-cookie` from the response in the current jar (default true). */
  absorb?: boolean;
  headers?: HeadersInit;
}

/** POST `/api/auth<path>` with a JSON body as the current request. */
export async function authPostJson(path: string, json: unknown, opts: AuthCallOptions = {}): Promise<Response> {
  const res = await callRoute(authPost as never, {
    method: "POST",
    path: `/api/auth${path}`,
    json,
    headers: opts.headers,
  });
  if (opts.absorb !== false) absorbSetCookie(res.headers);
  return res;
}

/** GET `/api/auth<path>` as the current request. */
export async function authGetPath(path: string, opts: AuthCallOptions = {}): Promise<Response> {
  const res = await callRoute(authGet as never, { method: "GET", path: `/api/auth${path}`, headers: opts.headers });
  if (opts.absorb !== false) absorbSetCookie(res.headers);
  return res;
}

/** Use a distinct trusted client address (Better-Auth / audit read `x-client-ip`). */
export function setClientIp(ip: string): void {
  setHeader("x-client-ip", ip);
  setHeader("x-forwarded-for", ip);
}

/** Name of the session-token cookie in the current jar, if any. */
export function sessionCookie(): string | undefined {
  return getRequestState().cookies.get("better-auth.session_token");
}

/** Cookie value of the pending two-factor challenge, if any. */
export function twoFactorCookie(): string | undefined {
  return getRequestState().cookies.get("better-auth.two_factor");
}

/**
 * The live session (bypassing the signed cookie cache) for a cookie set, or
 * null when it was revoked / expired.
 */
export async function sessionFor(cookies: Record<string, string>) {
  const { auth } = await import("@/lib/auth");
  const header = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  return auth.api.getSession({
    headers: new Headers({ cookie: header }),
    query: { disableCookieCache: true },
  });
}

/** Snapshot of the current cookie jar as a plain record. */
export function jarCookies(): Record<string, string> {
  return Object.fromEntries(getRequestState().cookies);
}

// ─── TOTP (RFC 6238) computed from the real secret ───────────────────────────

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Decode(input: string): Buffer {
  const clean = input.replace(/=+$/, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error(`invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Raw secret bytes from an `otpauth://totp/...` URI. */
export function secretFromTotpUri(uri: string): Buffer {
  const secret = new URL(uri).searchParams.get("secret");
  if (!secret) throw new Error(`no secret in ${uri}`);
  return base32Decode(secret);
}

/** Six-digit TOTP code for `secret` at `time` (30 s period, SHA-1). */
export function totpCode(secret: Buffer, time = Date.now(), offsetSteps = 0): string {
  const counter = Math.floor(time / 30_000) + offsetSteps;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", secret).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(bin % 1_000_000).padStart(6, "0");
}

/** A six-digit code that is NOT valid in the current ±1 step window. */
export function wrongTotpCode(secret: Buffer): string {
  const valid = new Set([-1, 0, 1].map((o) => totpCode(secret, Date.now(), o)));
  for (let i = 0; ; i++) {
    const candidate = String((123456 + i * 7919) % 1_000_000).padStart(6, "0");
    if (!valid.has(candidate)) return candidate;
  }
}
