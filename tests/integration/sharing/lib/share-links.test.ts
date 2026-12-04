import { beforeAll, describe, expect, it } from "vitest";
import { createShareLink, openShareLink, type ShareLinkItem } from "@/actions/share-links";
import { createFolder } from "@/actions/folders";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import {
  coarseIp,
  coarseUserAgent,
  consumeShareDownload,
  consumeShareView,
  getShareAccess,
  grantCookieName,
  grantCookieValue,
  hasGrant,
  hashShareToken,
  hashSharePassword,
  isGated,
  issueShareOtp,
  linkUrlToken,
  maskEmail,
  mintShareToken,
  previewKind,
  recordShareAccess,
  resolveShareLink,
  shareUrl,
  tokenFromNonce,
  verifyShareOtp,
  verifySharePassword,
  type ResolvedShareLink,
} from "@/lib/share-links";
import {
  actAs,
  actAsAnonymous,
  createUser,
  expectOk,
  getRequestState,
  setHeader,
  uploadFile,
  type TestUser,
} from "../../../helpers";
import { fromIp, HOUR, isoIn, notificationsOf } from "../../../helpers/sharing-helpers";

let owner: TestUser;

beforeAll(async () => {
  owner = await createUser();
});

async function fileLink(controls: Record<string, unknown> = {}, fileOpts: Parameters<typeof uploadFile>[0] = {}) {
  actAs(owner);
  const file = await uploadFile({ name: "shared.txt", ...fileOpts });
  const item = expectOk(await createShareLink({ kind: "FILE", fileId: file.id, ...controls }));
  actAsAnonymous();
  return { file, item, token: new URL(item.url).pathname.split("/").pop()! };
}

async function resolved(token: string): Promise<ResolvedShareLink> {
  const state = await resolveShareLink(token);
  if (!state.ok) throw new Error(`link did not resolve: ${state.reason}`);
  return state.link;
}

describe("tokens at rest", () => {
  it("stores only the SHA-256 of the URL token plus the nonce", async () => {
    const { item, token } = await fileLink();
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.tokenNonce).toBeTruthy();
    expect(row.token).toBe(hashShareToken(token));
    expect(row.token).not.toBe(token);
    expect(tokenFromNonce(row.tokenNonce!)).toBe(token);
    expect(linkUrlToken(row)).toBe(token);
    expect(shareUrl("https://x.test", row)).toBe(`https://x.test/s/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("mints a fresh nonce/hash pair every time", () => {
    const a = mintShareToken();
    const b = mintShareToken();
    expect(a.tokenNonce).not.toBe(b.tokenNonce);
    expect(a.token).toBe(hashShareToken(tokenFromNonce(a.tokenNonce)));
  });

  it("never accepts the stored digest itself as a URL token", async () => {
    const { item } = await fileLink();
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(await resolveShareLink(row.token)).toEqual({ ok: false, reason: "not_found" });
  });

  it("still resolves legacy links stored with a plain token and no nonce", async () => {
    const { item } = await fileLink();
    const legacy = `legacy-${Math.random().toString(36).slice(2)}`;
    await db.shareLink.update({ where: { id: item.id }, data: { token: legacy, tokenNonce: null } });
    const link = await resolved(legacy);
    expect(link.id).toBe(item.id);
    expect(linkUrlToken(link)).toBe(legacy);
    // A legacy token is not looked up by its digest.
    expect((await resolveShareLink(hashShareToken(legacy))).ok).toBe(false);
  });
});

describe("share passwords", () => {
  it("hashes with a random salt and verifies only the right password", async () => {
    const a = await hashSharePassword("open sesame");
    const b = await hashSharePassword("open sesame");
    expect(a).toMatch(/^scrypt:[\w-]+:[\w-]+$/);
    expect(a).not.toBe(b);
    expect(await verifySharePassword("open sesame", a)).toBe(true);
    expect(await verifySharePassword("open sesame!", a)).toBe(false);
    expect(await verifySharePassword("open sesame", "bcrypt:x:y")).toBe(false);
    expect(await verifySharePassword("open sesame", "garbage")).toBe(false);
  });
});

describe("resolveShareLink", () => {
  it("rejects empty, oversized and unknown tokens", async () => {
    expect(await resolveShareLink("")).toEqual({ ok: false, reason: "not_found" });
    expect(await resolveShareLink("x".repeat(129))).toEqual({ ok: false, reason: "not_found" });
    expect(await resolveShareLink("unknown-token")).toEqual({ ok: false, reason: "not_found" });
  });

  it("resolves a live FILE link with its file and creator", async () => {
    const { item, file, token } = await fileLink();
    const link = await resolved(token);
    expect(link.id).toBe(item.id);
    expect(link.file?.id).toBe(file.id);
    expect(link.createdBy).toMatchObject({ id: owner.id, role: "VIEWER" });
  });

  it("reports revoked and expired links", async () => {
    const revoked = await fileLink();
    await db.shareLink.update({ where: { id: revoked.item.id }, data: { revokedAt: new Date() } });
    expect(await resolveShareLink(revoked.token)).toEqual({ ok: false, reason: "revoked" });

    const expired = await fileLink({ expiresAt: isoIn(HOUR) });
    expect((await resolveShareLink(expired.token)).ok).toBe(true);
    await db.shareLink.update({ where: { id: expired.item.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await resolveShareLink(expired.token)).toEqual({ ok: false, reason: "expired" });
  });

  it("hides links whose file is deleted, expired or mention-restricted (not_found beats revoked)", async () => {
    const deleted = await fileLink();
    await db.shareLink.update({ where: { id: deleted.item.id }, data: { revokedAt: new Date() } });
    await db.file.update({ where: { id: deleted.file.id }, data: { deletedAt: new Date() } });
    expect(await resolveShareLink(deleted.token)).toEqual({ ok: false, reason: "not_found" });

    const expired = await fileLink();
    await db.file.update({ where: { id: expired.file.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await resolveShareLink(expired.token)).toEqual({ ok: false, reason: "not_found" });

    const restricted = await fileLink();
    await db.file.update({ where: { id: restricted.file.id }, data: { isMentionRestricted: true } });
    expect(await resolveShareLink(restricted.token)).toEqual({ ok: false, reason: "not_found" });
  });

  it("marks a download-capped link exhausted, unless it is view-only", async () => {
    const capped = await fileLink({ maxDownloads: 1 });
    await db.shareLink.update({ where: { id: capped.item.id }, data: { downloadCount: 1 } });
    expect(await resolveShareLink(capped.token)).toEqual({ ok: false, reason: "exhausted" });

    const viewOnly = await fileLink({ maxDownloads: 1, allowDownload: false });
    await db.shareLink.update({ where: { id: viewOnly.item.id }, data: { downloadCount: 1 } });
    expect((await resolveShareLink(viewOnly.token)).ok).toBe(true);
  });

  it("marks an upload-capped REQUEST link exhausted and deletes links with their folder", async () => {
    actAs(owner);
    expectOk(await createFolder({ parentPath: "/", name: "drop-lib" }));
    const item = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/drop-lib", maxUploads: 2 }));
    const token = new URL(item.url).pathname.split("/").pop()!;
    expect((await resolved(token)).folder?.path).toBe("/drop-lib");

    await db.shareLink.update({ where: { id: item.id }, data: { uploadCount: 2 } });
    expect(await resolveShareLink(token)).toEqual({ ok: false, reason: "exhausted" });

    await db.folder.delete({ where: { path: "/drop-lib" } });
    expect(await resolveShareLink(token)).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("getShareAccess and grants", () => {
  it("grants ungated links immediately", async () => {
    const { token, item } = await fileLink();
    const access = await getShareAccess(token);
    expect(access).toMatchObject({ ok: true, granted: true });
    expect(isGated((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })))).toBe(false);
  });

  it("requires a grant cookie for password, OTP and view-capped links", async () => {
    for (const controls of [{ password: "s3cret" }, { maxViews: 3 }]) {
      const { token } = await fileLink(controls);
      expect(await getShareAccess(token)).toMatchObject({ ok: true, granted: false });
    }
    expect(isGated({ passwordHash: null, requireOtp: true, maxViews: null })).toBe(true);
  });

  it("reports a view-capped link exhausted only to browsers without a grant", async () => {
    const { token, item } = await fileLink({ maxViews: 1 });
    expectOk(await openShareLink({ token }));
    const opener = new Map(getRequestState().cookies);
    expect(opener.has(grantCookieName(item.id))).toBe(true);

    actAsAnonymous();
    expect(await getShareAccess(token)).toEqual({ ok: false, reason: "exhausted" });

    getRequestState().cookies = opener;
    expect(await getShareAccess(token)).toMatchObject({ ok: true, granted: true });
  });

  it("binds the grant cookie to the token and password", async () => {
    const { token, item } = await fileLink({ password: "first" });
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    const value = grantCookieValue(row);
    getRequestState().cookies.set(grantCookieName(row.id), value);
    expect(await hasGrant(row)).toBe(true);
    expect(await getShareAccess(token)).toMatchObject({ ok: true, granted: true });

    expect(grantCookieValue({ ...row, passwordHash: await hashSharePassword("second") })).not.toBe(value);
    expect(grantCookieValue({ ...row, token: mintShareToken().token })).not.toBe(value);

    getRequestState().cookies.set(grantCookieName(row.id), value.slice(0, -2) + "xx");
    expect(await hasGrant(row)).toBe(false);
    getRequestState().cookies.set(grantCookieName(row.id), "short");
    expect(await hasGrant(row)).toBe(false);
  });
});

describe("atomic counters", () => {
  it("never lets concurrent downloads exceed maxDownloads", async () => {
    const { item } = await fileLink({ maxDownloads: 2 });
    const results = await Promise.all(Array.from({ length: 6 }, () => consumeShareDownload(item)));
    expect(results.filter(Boolean)).toHaveLength(2);
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.downloadCount).toBe(2);
    expect(row.lastAccessAt).not.toBeNull();
  });

  it("never lets concurrent opens exceed maxViews, and counts freely without a cap", async () => {
    const capped = await fileLink({ maxViews: 3 });
    const results = await Promise.all(Array.from({ length: 8 }, () => consumeShareView(capped.item)));
    expect(results.filter(Boolean)).toHaveLength(3);

    const free = await fileLink();
    for (let i = 0; i < 4; i++) expect(await consumeShareDownload(free.item)).toBe(true);
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: free.item.id } })).downloadCount).toBe(4);
  });

  it("refuses to count against a revoked link", async () => {
    const { item } = await fileLink();
    await db.shareLink.update({ where: { id: item.id }, data: { revokedAt: new Date() } });
    expect(await consumeShareDownload(item)).toBe(false);
    expect(await consumeShareView(item)).toBe(false);
  });
});

describe("email one-time codes", () => {
  it("verifies a code once and then reports it expired", async () => {
    const { item } = await fileLink();
    const code = await issueShareOtp(item.id);
    expect(code).toMatch(/^\d{6}$/);
    expect(await redis.ttl(`share:otp:${item.id}`)).toBeGreaterThan(590);
    expect(await verifyShareOtp(item.id, code)).toBe("ok");
    expect(await verifyShareOtp(item.id, code)).toBe("expired");
  });

  it("locks after five tries and a new code resets the counter", async () => {
    const { item } = await fileLink();
    const code = await issueShareOtp(item.id);
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) expect(await verifyShareOtp(item.id, wrong)).toBe("invalid");
    expect(await verifyShareOtp(item.id, code)).toBe("locked");
    expect(await verifyShareOtp(item.id, code)).toBe("expired");

    const fresh = await issueShareOtp(item.id);
    expect(await verifyShareOtp(item.id, wrong === fresh ? "222222" : wrong)).toBe("invalid");
    expect(await verifyShareOtp(item.id, fresh)).toBe("ok");
  });

  it("replaces a pending code when a new one is issued", async () => {
    const { item } = await fileLink();
    const first = await issueShareOtp(item.id);
    let second = await issueShareOtp(item.id);
    while (second === first) second = await issueShareOtp(item.id);
    expect(await verifyShareOtp(item.id, first)).toBe("invalid");
    expect(await verifyShareOtp(item.id, second)).toBe("ok");
  });

  it("reports expired when no code was ever issued", async () => {
    expect(await verifyShareOtp("no-such-link", "123456")).toBe("expired");
  });
});

describe("recordShareAccess", () => {
  it("logs a coarse IP / user agent, notifies the creator once, and dedupes repeats", async () => {
    const { item } = await fileLink({ label: "Quarterly" });
    const link = await resolved(new URL(item.url).pathname.split("/").pop()!);
    fromIp("198.51.100.77");
    setHeader("user-agent", "Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/120.0 Safari/537.36");

    await recordShareAccess(link, "VIEW", { countView: true });
    await recordShareAccess(link, "VIEW", { countView: true }); // same network, deduped

    const rows = await db.shareLinkAccess.findMany({ where: { linkId: item.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "VIEW", ip: "198.51.100.0/24", userAgent: "Chrome on Windows", detail: null });
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.viewCount).toBe(1);
    expect(row.lastAccessAt).not.toBeNull();

    // Another network logs again, but the owner is notified at most once per window.
    fromIp("192.0.2.5");
    await recordShareAccess(link, "VIEW");
    expect(await db.shareLinkAccess.count({ where: { linkId: item.id } })).toBe(2);
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).viewCount).toBe(1);
    const notes = (await notificationsOf(owner.id)).filter((n) => n.message.includes('"Quarterly"'));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({ type: "SHARE", fileId: link.fileId });
    expect(notes[0].message).toContain("(Chrome on Windows)");
  });

  it("logs downloads with their detail, deduped per detail", async () => {
    const { item, token } = await fileLink();
    const link = await resolved(token);
    await recordShareAccess(link, "DOWNLOAD", { detail: "a.txt" });
    await recordShareAccess(link, "DOWNLOAD", { detail: "a.txt" });
    await recordShareAccess(link, "DOWNLOAD", { detail: "b".repeat(300) });
    const rows = await db.shareLinkAccess.findMany({ where: { linkId: item.id }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => r.detail?.length)).toEqual([5, 200]);
  });

  it("always logs uploads and notifies for each", async () => {
    const uploader = await createUser();
    actAs(uploader);
    expectOk(await createFolder({ parentPath: "/", name: "uploads-log" }));
    const item = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/uploads-log", label: "Receipts" }));
    const link = await resolved(new URL(item.url).pathname.split("/").pop()!);
    actAsAnonymous();
    await recordShareAccess(link, "UPLOAD", { detail: "r.pdf" });
    await recordShareAccess(link, "UPLOAD", { detail: "r.pdf" });
    expect(await db.shareLinkAccess.count({ where: { linkId: item.id, event: "UPLOAD" } })).toBe(2);
    const notes = await notificationsOf(uploader.id);
    expect(notes.filter((n) => n.message.includes('"r.pdf" was uploaded to "uploads-log"'))).toHaveLength(2);
    expect(notes[0].message).toContain('file request "Receipts"');
  });

  it("names the email recipient in the open notification", async () => {
    const { item, token } = await fileLink();
    await db.shareLink.update({ where: { id: item.id }, data: { recipientEmail: "jane@example.test" } });
    await recordShareAccess(await resolved(token), "VIEW");
    const notes = await notificationsOf(owner.id);
    expect(notes[0].message).toContain("was opened by jane@example.test");
  });

  it("never throws when logging fails", async () => {
    const { token } = await fileLink();
    const link = await resolved(token);
    await expect(recordShareAccess({ ...link, id: "missing-link-id" }, "UPLOAD")).resolves.toBeUndefined();
  });
});

describe("pure helpers", () => {
  it("masks emails", () => {
    expect(maskEmail("jane.doe@example.com")).toBe("j•••e@example.com");
    expect(maskEmail("jo@example.com")).toBe("j•••@example.com");
    expect(maskEmail("not-an-email")).toBe("•••");
  });

  it("coarsens IPs to their network", () => {
    expect(coarseIp("203.0.113.99")).toBe("203.0.113.0/24");
    expect(coarseIp("::ffff:10.1.2.3")).toBe("10.1.2.0/24");
    expect(coarseIp("2001:db8:abcd:12::1")).toBe("2001:db8:abcd::/48");
    expect(coarseIp("::1")).toBe("0::/48");
    expect(coarseIp("unknown")).toBeNull();
    expect(coarseIp("")).toBeNull();
    expect(coarseIp(null)).toBeNull();
  });

  it("summarises user agents", () => {
    expect(coarseUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/17 Safari/605")).toBe("Safari on macOS");
    expect(coarseUserAgent("Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537")).toBe("Chrome on Android");
    expect(coarseUserAgent("Mozilla/5.0 (Windows NT 10.0) Chrome/120 Edg/120")).toBe("Edge on Windows");
    expect(coarseUserAgent("Mozilla/5.0 (X11; Linux x86_64; rv:120) Firefox/120")).toBe("Firefox on Linux");
    expect(coarseUserAgent("Mozilla/5.0 (iPhone) OPR/1 Safari/1")).toBe("Opera on iOS");
    expect(coarseUserAgent("curl/8.4.0")).toBe("Bot / script");
    expect(coarseUserAgent("vitest")).toBe("Other");
    expect(coarseUserAgent(null)).toBeNull();
  });

  it("knows which types can be previewed", () => {
    expect(previewKind("image/png")).toBe("image");
    expect(previewKind("image/svg+xml")).toBeNull();
    expect(previewKind("video/mp4")).toBe("video");
    expect(previewKind("audio/mpeg")).toBe("audio");
    expect(previewKind("application/pdf")).toBe("pdf");
    expect(previewKind("text/plain; charset=utf-8")).toBe("text");
    expect(previewKind("APPLICATION/JSON")).toBe("text");
    expect(previewKind("application/zip")).toBeNull();
  });
});
