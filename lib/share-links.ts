import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { cookies, headers } from "next/headers";
import type { File, Folder, ShareAccessEvent, ShareLink } from "@prisma/client";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { redis } from "@/lib/redis";
import { notify } from "@/lib/notify";
import { resolveClientIp } from "@/lib/client-ip";

/**
 * Public share links (plan/phase-14, extended for seamless sharing).
 *
 * A link is a bearer token for one file (FILE), a folder subtree (FOLDER) or
 * an upload drop box into a folder (REQUEST). Every request re-validates the
 * link's own controls (revoked, expiry, caps) and the target's live state.
 *
 * Tokens at rest: `ShareLink.token` holds SHA-256(token). The URL token is
 * HMAC(BETTER_AUTH_SECRET, tokenNonce), so a database dump alone cannot be
 * turned into working links while managers can still copy / QR them.
 * Regenerating replaces the nonce, which kills the old URL and every grant.
 *
 * Gated links (password, email OTP or a view cap) must be "opened" through a
 * server action, which consumes one view and sets an HMAC grant cookie for
 * this browser. The POST-only open also stops mail scanners and link
 * previewers from burning single-use links.
 */

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

const KEY_LENGTH = 32;
export const GRANT_COOKIE_MAX_AGE = 12 * 60 * 60; // 12 hours
/** Same (link, event, network) within this window is logged once. */
const ACCESS_DEDUPE_SECONDS = 10 * 60;
/** At most one "link opened" notification per link in this window. */
const OPEN_NOTIFY_SECONDS = 15 * 60;

// ─── Tokens ──────────────────────────────────────────────────────────────────

export function newTokenNonce(): string {
  return randomBytes(24).toString("base64url");
}

/** URL token for a nonce (256-bit HMAC, base64url). */
export function tokenFromNonce(nonce: string): string {
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(`share-token:${nonce}`)
    .digest("base64url");
}

export function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Fresh nonce + the hashed token column value for it. */
export function mintShareToken(): { tokenNonce: string; token: string } {
  const tokenNonce = newTokenNonce();
  return { tokenNonce, token: hashShareToken(tokenFromNonce(tokenNonce)) };
}

/** The URL token of a link (legacy links stored it in plain text). */
export function linkUrlToken(link: Pick<ShareLink, "token" | "tokenNonce">): string {
  return link.tokenNonce ? tokenFromNonce(link.tokenNonce) : link.token;
}

export function shareUrl(origin: string, link: Pick<ShareLink, "token" | "tokenNonce">): string {
  return `${origin}/s/${linkUrlToken(link)}`;
}

// ─── Passwords ───────────────────────────────────────────────────────────────

export async function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LENGTH);
  return `scrypt:${salt.toString("base64url")}:${hash.toString("base64url")}`;
}

export async function verifySharePassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, hashB64] = stored.split(":");
  if (scheme !== "scrypt" || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, "base64url");
  const actual = await scryptAsync(password, Buffer.from(saltB64, "base64url"), expected.length);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ─── Grants (per-browser access after opening a gated link) ──────────────────

type GrantFields = Pick<ShareLink, "id" | "token" | "passwordHash">;

export function grantCookieName(linkId: string): string {
  return `ac_share_${linkId}`;
}

/** Bound to the token and password: regenerating or re-passwording revokes it. */
export function grantCookieValue(link: GrantFields): string {
  return createHmac("sha256", env.BETTER_AUTH_SECRET)
    .update(`share-grant:${link.id}:${link.token}:${link.passwordHash ?? ""}`)
    .digest("base64url");
}

export function isGated(
  link: Pick<ShareLink, "passwordHash" | "requireOtp" | "maxViews">,
): boolean {
  return !!link.passwordHash || link.requireOtp || link.maxViews !== null;
}

export async function hasGrant(link: GrantFields): Promise<boolean> {
  const value = (await cookies()).get(grantCookieName(link.id))?.value;
  if (!value) return false;
  const expected = Buffer.from(grantCookieValue(link));
  const actual = Buffer.from(value);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

// ─── Email one-time codes ────────────────────────────────────────────────────

const OTP_TTL_SECONDS = 10 * 60;
const OTP_MAX_TRIES = 5;

function otpKey(linkId: string) {
  return `share:otp:${linkId}`;
}

/** New 6-digit code for a link (replaces any pending one). */
export async function issueShareOtp(linkId: string): Promise<string> {
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  await redis
    .multi()
    .set(otpKey(linkId), hashShareToken(`${linkId}:${code}`), "EX", OTP_TTL_SECONDS)
    .del(`${otpKey(linkId)}:tries`)
    .exec();
  return code;
}

/** Check (and on success consume) a link's pending code. */
export async function verifyShareOtp(
  linkId: string,
  code: string,
): Promise<"ok" | "invalid" | "expired" | "locked"> {
  const stored = await redis.get(otpKey(linkId));
  if (!stored) return "expired";
  const tries = await redis.incr(`${otpKey(linkId)}:tries`);
  await redis.expire(`${otpKey(linkId)}:tries`, OTP_TTL_SECONDS);
  if (tries > OTP_MAX_TRIES) {
    await redis.del(otpKey(linkId));
    return "locked";
  }
  const expected = Buffer.from(stored);
  const actual = Buffer.from(hashShareToken(`${linkId}:${code}`));
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return "invalid";
  await redis.del(otpKey(linkId), `${otpKey(linkId)}:tries`);
  return "ok";
}

/** `jane.doe@example.com` → `j•••e@example.com`. */
export function maskEmail(email: string): string {
  const [user, domain] = email.split("@");
  if (!domain) return "•••";
  const shown = user.length <= 2 ? `${user[0] ?? ""}•••` : `${user[0]}•••${user[user.length - 1]}`;
  return `${shown}@${domain}`;
}

// ─── Resolution ──────────────────────────────────────────────────────────────

export type ResolvedShareLink = ShareLink & {
  file: File | null;
  folder: Pick<Folder, "id" | "path" | "name"> | null;
  createdBy: { id: string; name: string; role: string } | null;
};

export type ShareLinkFailure = "not_found" | "revoked" | "expired" | "exhausted";

export type ShareLinkState =
  | { ok: true; link: ResolvedShareLink }
  | { ok: false; reason: ShareLinkFailure };

/**
 * Resolve a URL token to a usable link, or the reason it cannot be used.
 * Deleted, expired and mention-restricted files never resolve. View caps are
 * checked by `getShareAccess` (a browser holding a grant keeps access).
 */
export async function resolveShareLink(token: string): Promise<ShareLinkState> {
  if (!token || token.length > 128) return { ok: false, reason: "not_found" };

  const include = {
    file: true,
    folder: { select: { id: true, path: true, name: true } },
    createdBy: { select: { id: true, name: true, role: true } },
  } as const;
  const hashed = hashShareToken(token);
  // Hashed links match on the digest; legacy (nonce-less) links on the plain
  // token. A digest presented as a token never matches a hashed row.
  const link =
    (await db.shareLink.findFirst({ where: { token: hashed, tokenNonce: { not: null } }, include })) ??
    (await db.shareLink.findFirst({ where: { token, tokenNonce: null }, include }));
  if (!link) return { ok: false, reason: "not_found" };

  const now = Date.now();
  if (link.kind === "FILE") {
    const file = link.file;
    if (
      !file ||
      file.deletedAt ||
      (file.expiresAt && file.expiresAt.getTime() <= now) ||
      file.isMentionRestricted
    ) {
      return { ok: false, reason: "not_found" };
    }
  } else if (!link.folder) {
    return { ok: false, reason: "not_found" };
  }

  if (link.revokedAt) return { ok: false, reason: "revoked" };
  if (link.expiresAt && link.expiresAt.getTime() <= now) return { ok: false, reason: "expired" };
  if (
    link.kind === "FILE" &&
    link.allowDownload &&
    link.maxDownloads !== null &&
    link.downloadCount >= link.maxDownloads
  ) {
    return { ok: false, reason: "exhausted" };
  }
  if (link.kind === "REQUEST" && link.maxUploads !== null && link.uploadCount >= link.maxUploads) {
    return { ok: false, reason: "exhausted" };
  }
  return { ok: true, link };
}

export type ShareAccess =
  | { ok: false; reason: ShareLinkFailure }
  | { ok: true; link: ResolvedShareLink; granted: boolean };

/** Resolve a token plus whether this browser may use it right now. */
export async function getShareAccess(token: string): Promise<ShareAccess> {
  const state = await resolveShareLink(token);
  if (!state.ok) return state;
  const { link } = state;
  const granted = !isGated(link) || (await hasGrant(link));
  if (!granted && link.maxViews !== null && link.viewCount >= link.maxViews) {
    return { ok: false, reason: "exhausted" };
  }
  return { ok: true, link, granted };
}

/** Atomically count one open against `maxViews`; false when none are left. */
export async function consumeShareView(link: Pick<ShareLink, "id" | "maxViews">) {
  const result = await db.shareLink.updateMany({
    where: {
      id: link.id,
      revokedAt: null,
      ...(link.maxViews !== null ? { viewCount: { lt: link.maxViews } } : {}),
    },
    data: { viewCount: { increment: 1 }, lastAccessAt: new Date() },
  });
  return result.count === 1;
}

/**
 * Atomically count one download, honoring the cap under concurrency.
 * Returns false when the cap was reached by a concurrent request.
 */
export async function consumeShareDownload(link: Pick<ShareLink, "id" | "maxDownloads">) {
  const result = await db.shareLink.updateMany({
    where: {
      id: link.id,
      revokedAt: null,
      ...(link.maxDownloads !== null ? { downloadCount: { lt: link.maxDownloads } } : {}),
    },
    data: { downloadCount: { increment: 1 }, lastAccessAt: new Date() },
  });
  return result.count === 1;
}

// ─── Analytics ───────────────────────────────────────────────────────────────

/** Client IP truncated to its network: IPv4 /24, IPv6 /48. */
export function coarseIp(raw: string | null | undefined): string | null {
  const ip = raw?.trim();
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(":")) {
    const groups = ip.split("::")[0].split(":").filter(Boolean).slice(0, 3);
    return `${groups.join(":") || "0"}::/48`;
  }
  return null;
}

export async function clientIp(): Promise<string> {
  // Resolved from the request itself (the last X-Forwarded-For hop, never the
  // spoofable left-most entry), not from the header proxy.ts writes: the
  // streaming /api/s/[token]/upload route is excluded from the proxy, so a
  // client-sent x-client-ip would reach it unchecked. Same value either way.
  return resolveClientIp(await headers());
}

/** Short, human-readable user agent: browser + OS, never the full string. */
export function coarseUserAgent(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const browser =
    /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : /curl|wget|python|bot|spider|crawl/i.test(ua) ? "Bot / script"
    : "Other";
  const os =
    /Android/.test(ua) ? "Android"
    : /iPhone|iPad|iPod/.test(ua) ? "iOS"
    : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux"
    : null;
  return os ? `${browser} on ${os}` : browser;
}

function targetName(link: ResolvedShareLink): string {
  return link.kind === "FILE" ? (link.file?.displayName ?? "a file") : (link.folder?.name ?? "a folder");
}

/**
 * Log one access of a share link and tell its creator. Repeats of the same
 * (event, network, detail) within ten minutes are collapsed so refreshes and
 * hammering cannot flood the log or the owner's notifications.
 * `countView` also bumps `viewCount` for a fresh view (ungated links; gated
 * links count in `consumeShareView`).
 * Never throws: analytics must not break the visitor's request.
 */
export async function recordShareAccess(
  link: ResolvedShareLink,
  event: ShareAccessEvent,
  opts: { detail?: string | null; countView?: boolean } = {},
): Promise<void> {
  const { detail, countView = false } = opts;
  try {
    const h = await headers();
    const ip = coarseIp(await clientIp());
    const userAgent = coarseUserAgent(h.get("user-agent"));
    const cleanDetail = detail ? detail.slice(0, 200) : null;

    const fresh = await redis.set(
      `share:seen:${link.id}:${event}:${ip ?? "?"}:${hashShareToken(cleanDetail ?? "")}`,
      "1",
      "EX",
      ACCESS_DEDUPE_SECONDS,
      "NX",
    );
    if (event !== "UPLOAD" && fresh !== "OK") return;

    await db.shareLinkAccess.create({
      data: { linkId: link.id, event, ip, userAgent, detail: cleanDetail },
    });
    if (event === "VIEW") {
      await db.shareLink.update({
        where: { id: link.id },
        data: { lastAccessAt: new Date(), ...(countView ? { viewCount: { increment: 1 } } : {}) },
      });
    }

    const ownerId = link.createdById ?? link.file?.ownerId ?? null;
    if (!ownerId) return;
    const name = link.label ? `"${link.label}"` : `for "${targetName(link)}"`;
    if (event === "UPLOAD") {
      await notify([ownerId], {
        type: "SHARE",
        message: `"${cleanDetail ?? "A file"}" was uploaded to "${targetName(link)}" through your file request ${link.label ? `"${link.label}"` : "link"}`,
      });
    } else if (event === "VIEW") {
      const first = await redis.set(`share:notify:${link.id}`, "1", "EX", OPEN_NOTIFY_SECONDS, "NX");
      if (first !== "OK") return;
      const who = link.recipientEmail ? ` by ${link.recipientEmail}` : "";
      await notify([ownerId], {
        type: "SHARE",
        fileId: link.fileId,
        message: `Your share link ${name} was opened${who}${userAgent ? ` (${userAgent})` : ""}`,
      });
    }
  } catch (err) {
    console.error("[share-links] failed to record access:", err);
  }
}

// ─── Previews ────────────────────────────────────────────────────────────────

export type PreviewKind = "image" | "video" | "audio" | "pdf" | "text";

const PREVIEW_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

/** How a shared file can be shown in the browser, or null if it cannot. */
export function previewKind(mimeType: string): PreviewKind | null {
  const t = mimeType.split(";")[0].trim().toLowerCase();
  if (PREVIEW_IMAGE_TYPES.has(t)) return "image";
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  if (t === "application/pdf") return "pdf";
  if (t.startsWith("text/") || ["application/json", "application/xml", "application/x-yaml", "application/yaml"].includes(t)) {
    return "text";
  }
  return null;
}
