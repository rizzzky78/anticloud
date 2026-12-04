import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { env } from "@/lib/env";
import {
  GRANT_COOKIE_MAX_AGE,
  coarseIp,
  coarseUserAgent,
  grantCookieName,
  grantCookieValue,
  hashSharePassword,
  hashShareToken,
  isGated,
  linkUrlToken,
  maskEmail,
  mintShareToken,
  newTokenNonce,
  previewKind,
  shareUrl,
  tokenFromNonce,
  verifySharePassword,
} from "@/lib/share-links";

const BASE64URL = /^[A-Za-z0-9_-]+$/;
const hmac = (data: string) => createHmac("sha256", env.BETTER_AUTH_SECRET).update(data).digest("base64url");

describe("lib/share-links pure helpers", () => {
  describe("tokens", () => {
    it("newTokenNonce returns 24 random bytes as base64url", () => {
      const nonces = new Set(Array.from({ length: 50 }, () => newTokenNonce()));
      expect(nonces.size).toBe(50);
      for (const n of nonces) {
        expect(n).toMatch(BASE64URL);
        expect(Buffer.from(n, "base64url")).toHaveLength(24);
      }
    });

    it("tokenFromNonce is an HMAC of the nonce under BETTER_AUTH_SECRET", () => {
      const token = tokenFromNonce("nonce-1");
      expect(token).toBe(hmac("share-token:nonce-1"));
      expect(token).toMatch(BASE64URL);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
      expect(tokenFromNonce("nonce-1")).toBe(token);
      expect(tokenFromNonce("nonce-2")).not.toBe(token);
    });

    it("hashShareToken is hex SHA-256", () => {
      expect(hashShareToken("abc")).toBe(createHash("sha256").update("abc").digest("hex"));
      expect(hashShareToken("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    });

    it("mintShareToken stores only the hash of the URL token", () => {
      const { tokenNonce, token } = mintShareToken();
      expect(token).toBe(hashShareToken(tokenFromNonce(tokenNonce)));
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(token).not.toContain(tokenFromNonce(tokenNonce));
    });

    it("linkUrlToken derives the URL token from the nonce, or falls back to a legacy plain token", () => {
      expect(linkUrlToken({ token: "stored-hash", tokenNonce: "n" })).toBe(tokenFromNonce("n"));
      expect(linkUrlToken({ token: "legacy-plain", tokenNonce: null })).toBe("legacy-plain");
      expect(linkUrlToken({ token: "legacy-plain", tokenNonce: "" })).toBe("legacy-plain");
    });

    it("shareUrl builds /s/<token> on the given origin", () => {
      expect(shareUrl("https://cloud.example.com", { token: "t", tokenNonce: null })).toBe("https://cloud.example.com/s/t");
      expect(shareUrl("http://localhost:3000", { token: "x", tokenNonce: "n" })).toBe(
        `http://localhost:3000/s/${tokenFromNonce("n")}`,
      );
    });
  });

  describe("passwords", () => {
    it("hashes with scrypt and a random salt", async () => {
      const a = await hashSharePassword("correct horse");
      const b = await hashSharePassword("correct horse");
      expect(a).toMatch(/^scrypt:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
      expect(a).not.toBe(b);
      const [, salt, hash] = a.split(":");
      expect(Buffer.from(salt, "base64url")).toHaveLength(16);
      expect(Buffer.from(hash, "base64url")).toHaveLength(32);
    });

    it.each([["correct horse"], [""], ["日本語パスワード🔑"], ["x".repeat(1000)]])(
      "verifies the right password %#",
      async (pw) => {
        const stored = await hashSharePassword(pw);
        await expect(verifySharePassword(pw, stored)).resolves.toBe(true);
      },
    );

    it.each([["Correct horse"], ["correct horse "], [""], ["correct"]])("rejects wrong password %j", async (pw) => {
      const stored = await hashSharePassword("correct horse");
      await expect(verifySharePassword(pw, stored)).resolves.toBe(false);
    });

    it.each([
      ["empty", ""],
      ["wrong scheme", "bcrypt:abc:def"],
      ["missing hash", "scrypt:abc"],
      ["missing salt", "scrypt::def"],
      ["plain text", "correct horse"],
    ])("rejects a malformed stored value (%s)", async (_label, stored) => {
      await expect(verifySharePassword("correct horse", stored)).resolves.toBe(false);
    });
  });

  describe("grants", () => {
    const link = { id: "link1", token: "tok", passwordHash: null };

    it("names the cookie per link and keeps it for 12 hours", () => {
      expect(grantCookieName("abc")).toBe("ac_share_abc");
      expect(GRANT_COOKIE_MAX_AGE).toBe(12 * 60 * 60);
    });

    it("binds the grant to link id, token and password", () => {
      const value = grantCookieValue(link);
      expect(value).toBe(hmac("share-grant:link1:tok:"));
      expect(grantCookieValue({ ...link, token: "regenerated" })).not.toBe(value);
      expect(grantCookieValue({ ...link, passwordHash: "scrypt:a:b" })).not.toBe(value);
      expect(grantCookieValue({ ...link, id: "link2" })).not.toBe(value);
    });

    it.each([
      [{ passwordHash: null, requireOtp: false, maxViews: null }, false],
      [{ passwordHash: "scrypt:a:b", requireOtp: false, maxViews: null }, true],
      [{ passwordHash: null, requireOtp: true, maxViews: null }, true],
      [{ passwordHash: null, requireOtp: false, maxViews: 1 }, true],
      [{ passwordHash: null, requireOtp: false, maxViews: 0 }, true],
      [{ passwordHash: "", requireOtp: false, maxViews: null }, false],
    ])("isGated(%j) → %s", (l, expected) => {
      expect(isGated(l)).toBe(expected);
    });
  });

  describe("maskEmail", () => {
    it.each([
      ["jane.doe@example.com", "j•••e@example.com"],
      ["abc@example.com", "a•••c@example.com"],
      ["ab@example.com", "a•••@example.com"],
      ["a@example.com", "a•••@example.com"],
      ["@example.com", "•••@example.com"],
      ["no-at-sign", "•••"],
      ["", "•••"],
      ["a@b@c", "a•••@b"],
    ])("maskEmail(%j) → %j", (email, expected) => {
      expect(maskEmail(email)).toBe(expected);
    });
  });

  describe("coarseIp", () => {
    it.each([
      ["203.0.113.77", "203.0.113.0/24"],
      [" 10.1.2.3 ", "10.1.2.0/24"],
      ["::ffff:192.168.1.20", "192.168.1.0/24"],
      ["::FFFF:192.168.1.20", "192.168.1.0/24"],
      ["2001:db8:abcd:12::1", "2001:db8:abcd::/48"],
      ["2001:db8::1", "2001:db8::/48"],
      ["::1", "0::/48"],
      ["fe80::1%eth0", "fe80::/48"],
    ])("coarseIp(%j) → %j", (raw, expected) => {
      expect(coarseIp(raw)).toBe(expected);
    });

    it.each([[null], [undefined], [""], ["   "], ["unknown"], ["not.an.ip"], ["1.2.3"]])(
      "coarseIp(%j) → null",
      (raw) => {
        expect(coarseIp(raw)).toBeNull();
      },
    );
  });

  describe("coarseUserAgent", () => {
    it.each([
      [
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0",
        "Edge on Windows",
      ],
      [
        "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 OPR/106.0",
        "Opera on Windows",
      ],
      ["Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0", "Firefox on Linux"],
      [
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        "Chrome on macOS",
      ],
      [
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        "Safari on iOS",
      ],
      [
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
        "Chrome on Android",
      ],
      ["curl/8.4.0", "Bot / script"],
      ["python-requests/2.31", "Bot / script"],
      ["Googlebot/2.1 (+http://www.google.com/bot.html)", "Bot / script"],
      ["SomethingElse/1.0", "Other"],
    ])("coarseUserAgent(%j) → %j", (ua, expected) => {
      expect(coarseUserAgent(ua)).toBe(expected);
    });

    it.each([[null], [undefined], [""]])("coarseUserAgent(%j) → null", (ua) => {
      expect(coarseUserAgent(ua)).toBeNull();
    });
  });

  describe("previewKind", () => {
    it.each([
      ["image/png", "image"],
      ["IMAGE/JPEG", "image"],
      ["image/gif", "image"],
      ["image/webp", "image"],
      ["image/avif", "image"],
      ["image/bmp", "image"],
      ["video/mp4", "video"],
      ["audio/mpeg; codecs=mp3", "audio"],
      ["application/pdf", "pdf"],
      ["text/plain", "text"],
      ["text/html", "text"],
      ["application/json", "text"],
      ["application/xml", "text"],
      ["application/x-yaml", "text"],
      ["application/yaml", "text"],
    ])("previewKind(%j) → %s", (mime, kind) => {
      expect(previewKind(mime)).toBe(kind);
    });

    it.each([["image/svg+xml"], ["image/x-icon"], ["image/tiff"], ["application/zip"], ["application/octet-stream"], [""]])(
      "previewKind(%j) → null",
      (mime) => {
        expect(previewKind(mime)).toBeNull();
      },
    );
  });
});
