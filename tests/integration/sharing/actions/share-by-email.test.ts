import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startSmtpSink, type SmtpSink } from "../../../helpers/sharing-smtp";

/**
 * Share-by-email with email CONFIGURED: EMAIL_FROM + SMTP_URL pointing at a
 * real SMTP receiver running in this process (tests/helpers/sharing-smtp.ts).
 * `emailEnabled` is computed when lib/env loads, so the module graph is
 * re-imported after the environment is set.
 */

type Helpers = typeof import("../../../helpers");
type Actions = typeof import("@/actions/share-links");
type ShareLib = typeof import("@/lib/share-links");
type SharingHelpers = typeof import("../../../helpers/sharing-helpers");

let sink: SmtpSink;
let h: Helpers;
let a: Actions;
let lib: ShareLib;
let sh: SharingHelpers;
let db: typeof import("@/lib/db").db;
let owner: Awaited<ReturnType<Helpers["createUser"]>>;
let stranger: Awaited<ReturnType<Helpers["createUser"]>>;
const saved = { EMAIL_FROM: process.env.EMAIL_FROM, SMTP_URL: process.env.SMTP_URL };

beforeAll(async () => {
  sink = await startSmtpSink();
  process.env.EMAIL_FROM = "Anticloud <noreply@anticloud.test>";
  process.env.SMTP_URL = sink.url;
  vi.resetModules();
  h = await import("../../../helpers");
  sh = await import("../../../helpers/sharing-helpers");
  a = await import("@/actions/share-links");
  lib = await import("@/lib/share-links");
  db = (await import("@/lib/db")).db;
  expect((await import("@/lib/env")).emailEnabled).toBe(true);
  owner = await h.createUser({ name: "Mail Owner" });
  stranger = await h.createUser();
});

afterAll(async () => {
  process.env.EMAIL_FROM = saved.EMAIL_FROM;
  process.env.SMTP_URL = saved.SMTP_URL;
  await sink?.close();
});

async function ownFile(name = "mailed.txt") {
  h.actAs(owner);
  return h.uploadFile({ name });
}

function mailsTo(address: string) {
  return sink.messages.filter((m) => m.to.includes(address));
}

describe("shareByEmail (configured)", () => {
  it("reports email as enabled to signed-in users", async () => {
    h.actAs(owner);
    expect(h.expectOk(await a.getShareEmailEnabled())).toBe(true);
  });

  it("validates recipients and the link target", async () => {
    const file = await ownFile();
    const link = { kind: "FILE", fileId: file.id };
    h.expectErr(await a.shareByEmail({ link, emails: [] }), "BAD_REQUEST", "Add at least one email address");
    h.expectErr(await a.shareByEmail({ link, emails: ["not-an-email"] }), "BAD_REQUEST", "Enter valid email addresses");
    const many = Array.from({ length: 21 }, (_, i) => `r${i}@example.test`);
    h.expectErr(await a.shareByEmail({ link, emails: many }), "BAD_REQUEST", "At most 20 recipients");

    h.actAs(stranger);
    h.expectErr(await a.shareByEmail({ link, emails: ["x@example.test"] }), "FORBIDDEN");
    h.actAsAnonymous();
    h.expectErr(await a.shareByEmail({ link, emails: ["x@example.test"] }), "UNAUTHORIZED");
    expect(await db.shareLink.count({ where: { fileId: file.id } })).toBe(0);
  });

  it("creates one personal link per (deduplicated) recipient and mails each its own URL", async () => {
    const file = await ownFile("Budget <2030>.txt");
    const before = sink.messages.length;
    const result = h.expectOk(
      await a.shareByEmail({
        link: { kind: "FILE", fileId: file.id, maxViews: 1 },
        emails: ["Ann@Example.test", "ann@example.test", "bob@example.test"],
        message: "Please review\u0001 by Friday",
      }),
    );
    expect(result).toEqual({ sent: ["ann@example.test", "bob@example.test"], failed: [] });
    expect(sink.messages.length - before).toBe(2);

    const links = await db.shareLink.findMany({ where: { fileId: file.id }, orderBy: { recipientEmail: "asc" } });
    expect(links.map((l) => [l.recipientEmail, l.maxViews, l.requireOtp])).toEqual([
      ["ann@example.test", 1, false],
      ["bob@example.test", 1, false],
    ]);
    for (const link of links) {
      const [mail] = mailsTo(link.recipientEmail!);
      const text = sink.text(mail);
      expect(mail.from).toBe("noreply@anticloud.test");
      expect(text).toContain(lib.shareUrl(process.env.APP_URL!, link));
      expect(text).toContain("Mail Owner shared a file with you");
      expect(text).toContain("Please review by Friday");
      expect(text).toContain("The link works once");
    }
    const audits = await sh.auditRows("share_link.create", file.id);
    expect(audits).toHaveLength(2);
    expect(audits.every((r) => (r.metadata as { emailed: boolean }).emailed)).toBe(true);
  });

  it("deletes the link of a recipient whose delivery fails", async () => {
    const file = await ownFile();
    sink.rejectRecipients.add("bounce@example.test");
    try {
      const result = h.expectOk(
        await a.shareByEmail({ link: { kind: "FILE", fileId: file.id }, emails: ["bounce@example.test", "ok@example.test"] }),
      );
      expect(result).toEqual({ sent: ["ok@example.test"], failed: ["bounce@example.test"] });
    } finally {
      sink.rejectRecipients.delete("bounce@example.test");
    }
    const links = await db.shareLink.findMany({ where: { fileId: file.id } });
    expect(links.map((l) => l.recipientEmail)).toEqual(["ok@example.test"]);
  });

  it("emails folder links and file requests with matching wording", async () => {
    h.actAs(owner);
    const { createFolder } = await import("@/actions/folders");
    h.expectOk(await createFolder({ parentPath: "/", name: "mail-folder" }));
    h.expectOk(await a.shareByEmail({ link: { kind: "FOLDER", folderPath: "/mail-folder" }, emails: ["f@example.test"] }));
    h.expectOk(await a.shareByEmail({ link: { kind: "REQUEST", folderPath: "/mail-folder" }, emails: ["q@example.test"] }));
    expect(sink.text(mailsTo("f@example.test")[0])).toContain('shared a folder with you: "mail-folder"');
    expect(sink.text(mailsTo("q@example.test")[0])).toContain('asked you to upload files to "mail-folder"');
  });
});

describe("resendShareEmail (configured)", () => {
  it("re-sends the same URL to the original recipient", async () => {
    const file = await ownFile();
    h.expectOk(await a.shareByEmail({ link: { kind: "FILE", fileId: file.id }, emails: ["again@example.test"] }));
    const link = await db.shareLink.findFirstOrThrow({ where: { fileId: file.id } });
    expect(h.expectOk(await a.resendShareEmail({ linkId: link.id }))).toEqual({ linkId: link.id });
    const mails = mailsTo("again@example.test");
    expect(mails).toHaveLength(2);
    const url = lib.shareUrl(process.env.APP_URL!, link);
    expect(mails.every((m) => sink.text(m).includes(url))).toBe(true);
  });

  it("refuses links that were not emailed, revoked links, strangers and unknown ids", async () => {
    const file = await ownFile();
    const plain = h.expectOk(await a.createShareLink({ kind: "FILE", fileId: file.id }));
    h.expectErr(await a.resendShareEmail({ linkId: plain.id }), "BAD_REQUEST", "This link was not shared by email");
    h.expectErr(await a.resendShareEmail({ linkId: "missing" }), "NOT_FOUND");
    h.expectErr(await a.resendShareEmail({ linkId: "" }), "BAD_REQUEST");

    h.expectOk(await a.shareByEmail({ link: { kind: "FILE", fileId: file.id }, emails: ["rev@example.test"] }));
    const emailed = await db.shareLink.findFirstOrThrow({ where: { recipientEmail: "rev@example.test" } });
    h.actAs(stranger);
    h.expectErr(await a.resendShareEmail({ linkId: emailed.id }), "FORBIDDEN");
    h.actAs(owner);
    h.expectOk(await a.revokeShareLink({ linkId: emailed.id }));
    h.expectErr(await a.resendShareEmail({ linkId: emailed.id }), "BAD_REQUEST", "This link has been revoked");
  });
});

describe("email one-time codes (configured)", () => {
  async function otpLink(email: string) {
    const file = await ownFile("otp.txt");
    h.expectOk(await a.shareByEmail({ link: { kind: "FILE", fileId: file.id }, emails: [email], requireOtp: true }));
    const link = await db.shareLink.findFirstOrThrow({ where: { fileId: file.id } });
    h.actAsAnonymous();
    return { link, token: lib.linkUrlToken(link) };
  }

  function lastCode(email: string): string {
    const mails = mailsTo(email);
    const match = /verification code for "[^"]*" is (\d{6})/.exec(sink.text(mails[mails.length - 1]));
    if (!match) throw new Error("no code in mail");
    return match[1];
  }

  it("mails a code to the recipient and opens the link with it", async () => {
    const { link, token } = await otpLink("otp.user@example.test");
    expect(link.requireOtp).toBe(true);
    expect(sink.text(mailsTo("otp.user@example.test")[0])).toContain("one-time code");

    expect(h.expectOk(await a.openShareLink({ token }))).toEqual({ ok: false, message: "Enter the code sent to your email." });
    expect(h.expectOk(await a.sendShareOtp({ token }))).toEqual({
      ok: true,
      message: "We sent a 6-digit code to o•••r@example.test.",
    });
    const code = lastCode("otp.user@example.test");
    const wrong = code === "000000" ? "111111" : "000000";

    expect(h.expectOk(await a.openShareLink({ token, code: wrong }))).toEqual({ ok: false, message: "That code is not correct." });
    expect(await sh.auditRows("share_link.otp_failed", link.fileId!)).toHaveLength(1);
    expect(h.expectOk(await a.openShareLink({ token, code: "12ab56" }))).toEqual({ ok: false, message: "Invalid request." });

    expect(h.expectOk(await a.openShareLink({ token, code }))).toEqual({ ok: true });
    expect(h.getRequestState().cookies.has(lib.grantCookieName(link.id))).toBe(true);
    expect(await lib.getShareAccess(token)).toMatchObject({ ok: true, granted: true });
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: link.id } })).viewCount).toBe(1);

    // The code is single-use.
    h.actAsAnonymous();
    expect(h.expectOk(await a.openShareLink({ token, code }))).toEqual({
      ok: false,
      message: "The code has expired. Request a new one.",
    });
  });

  it("rate-limits code requests per client (3 / 10 min) and per link (6 / hour)", async () => {
    const { token } = await otpLink("limits@example.test");
    sh.fromIp("198.51.100.60");
    for (let i = 0; i < 3; i++) expect(h.expectOk(await a.sendShareOtp({ token })).ok).toBe(true);
    expect(h.expectOk(await a.sendShareOtp({ token }))).toEqual({ ok: false, message: "Too many codes requested. Try again later." });

    // Rejected requests still count against the link window: 4 used so far.
    sh.fromIp("198.51.100.61");
    expect(h.expectOk(await a.sendShareOtp({ token })).ok).toBe(true);
    sh.fromIp("198.51.100.62");
    expect(h.expectOk(await a.sendShareOtp({ token })).ok).toBe(true);
    sh.fromIp("198.51.100.63");
    expect(h.expectOk(await a.sendShareOtp({ token }))).toEqual({ ok: false, message: "Too many codes requested. Try again later." });
    expect(mailsTo("limits@example.test").length).toBe(1 + 5);
  });

  it("locks a code after five wrong tries and caps wrong codes per link at 15 an hour", async () => {
    const { link, token } = await otpLink("guess@example.test");
    const badFor = (code: string) => (code === "000000" ? "111111" : "000000");

    // Round 1: five wrong guesses, then the right code is refused (locked) — 6 failures.
    // Round 2: five more (11). Round 3: four more reach the per-link cap of 15.
    for (const [round, guesses] of [[0, 5], [1, 5], [2, 4]] as const) {
      const code = await lib.issueShareOtp(link.id);
      for (let i = 0; i < guesses; i++) {
        sh.fromIp(`203.0.113.${round * 10 + i + 1}`);
        expect(h.expectOk(await a.openShareLink({ token, code: badFor(code) })).message).toBe("That code is not correct.");
      }
      if (round === 0) {
        sh.fromIp("203.0.113.99");
        expect(h.expectOk(await a.openShareLink({ token, code }))).toEqual({
          ok: false,
          message: "Too many wrong codes. Request a new one.",
        });
      }
    }
    expect(await sh.auditRows("share_link.otp_failed", link.fileId!)).toHaveLength(15);
    const fresh = await lib.issueShareOtp(link.id);
    sh.fromIp("203.0.113.200");
    expect(h.expectOk(await a.openShareLink({ token, code: fresh }))).toEqual({
      ok: false,
      message: "Too many wrong codes. Try again later.",
    });
  });

  it("refuses codes for links that do not require one, and bad payloads", async () => {
    const file = await ownFile();
    const plain = h.expectOk(await a.createShareLink({ kind: "FILE", fileId: file.id }));
    h.actAsAnonymous();
    expect(h.expectOk(await a.sendShareOtp({ token: sh.tokenOf(plain) }))).toEqual({
      ok: false,
      message: "This link is no longer available.",
    });
    expect(h.expectOk(await a.sendShareOtp({ token: "" }))).toEqual({ ok: false, message: "Invalid request." });
    expect(h.expectOk(await a.sendShareOtp({ token: "nope" }))).toEqual({ ok: false, message: "This link is no longer available." });
  });

  it("reports a delivery failure for the code without leaking details", async () => {
    const { token } = await otpLink("flaky@example.test");
    sink.rejectRecipients.add("flaky@example.test");
    try {
      expect(h.expectOk(await a.sendShareOtp({ token }))).toEqual({
        ok: false,
        message: "The code could not be sent. Try again later.",
      });
    } finally {
      sink.rejectRecipients.delete("flaky@example.test");
    }
  });
});
