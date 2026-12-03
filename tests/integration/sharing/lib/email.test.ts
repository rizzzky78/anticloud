import { beforeAll, describe, expect, it } from "vitest";
import {
  createShareLink,
  getShareEmailEnabled,
  resendShareEmail,
  sendShareOtp,
  shareByEmail,
} from "@/actions/share-links";
import { db } from "@/lib/db";
import { emailEnabled } from "@/lib/env";
import { sendEmail, shareLinkEmail, shareOtpEmail } from "@/lib/email";
import { AppError } from "@/lib/result";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { tokenOf } from "../../../helpers/sharing-helpers";

/**
 * The default test environment has no EMAIL_FROM / SMTP_URL / RESEND_API_KEY.
 * Everything that would send mail must fail cleanly. The configured path is
 * covered by tests/integration/sharing/actions/share-by-email.test.ts against
 * an in-process SMTP receiver. The Resend HTTP transport is NOT covered (it
 * would need the external api.resend.com service).
 */

let owner: TestUser;

beforeAll(async () => {
  owner = await createUser({ name: "Sam Sender" });
});

describe("email when not configured", () => {
  it("reports email as disabled", async () => {
    expect(emailEnabled).toBe(false);
    actAsAnonymous();
    expectErr(await getShareEmailEnabled(), "UNAUTHORIZED");
    actAs(owner);
    expect(expectOk(await getShareEmailEnabled())).toBe(false);
  });

  it("refuses to send with a user-facing BAD_REQUEST", async () => {
    const err = await sendEmail({ to: "a@example.test", subject: "s", html: "h", text: "t" }).catch((e) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: "BAD_REQUEST", message: "Email is not configured on this server" });
  });

  it("refuses share-by-email and resend without creating links", async () => {
    actAs(owner);
    const file = await uploadFile();
    expectErr(
      await shareByEmail({ link: { kind: "FILE", fileId: file.id }, emails: ["x@example.test"] }),
      "BAD_REQUEST",
      "Email is not configured on this server",
    );
    expect(await db.shareLink.count({ where: { fileId: file.id } })).toBe(0);

    const link = expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    expectErr(await resendShareEmail({ linkId: link.id }), "BAD_REQUEST", "Email is not configured on this server");

    actAsAnonymous();
    expectErr(await shareByEmail({ link: { kind: "FILE", fileId: file.id }, emails: ["x@example.test"] }), "UNAUTHORIZED");
  });

  it("tells an OTP-link visitor the code could not be sent", async () => {
    actAs(owner);
    const file = await uploadFile();
    const link = expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    // An emailed OTP link created while email still worked (e.g. config later removed).
    await db.shareLink.update({ where: { id: link.id }, data: { recipientEmail: "r@example.test", requireOtp: true } });
    actAsAnonymous();
    expect(expectOk(await sendShareOtp({ token: tokenOf(link) }))).toEqual({
      ok: false,
      message: "The code could not be sent. Try again later.",
    });
  });
});

describe("email templates", () => {
  const base = {
    senderName: "Alex <script>",
    itemName: 'Report "Q4" & more',
    kind: "FILE" as const,
    url: "https://cloud.example.test/s/abc?x=1&y=2",
    message: null,
    expiresAt: null,
    maxViews: null,
    requireOtp: false,
  };

  it("escapes HTML and keeps the subject on one line", () => {
    const mail = shareLinkEmail({ ...base, senderName: "Alex\r\nBcc: evil@example.test" });
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.subject).toBe('Alex Bcc: evil@example.test shared a file with you: "Report "Q4" & more"');
    const escaped = shareLinkEmail(base);
    expect(escaped.html).toContain("Alex &lt;script&gt;");
    expect(escaped.html).not.toContain("<script>");
    expect(escaped.html).toContain("https://cloud.example.test/s/abc?x=1&amp;y=2");
    expect(escaped.text).toContain("Open: https://cloud.example.test/s/abc?x=1&y=2");
  });

  it("describes folders, requests and every link control", () => {
    const expires = new Date("2030-01-02T03:04:05Z");
    const folder = shareLinkEmail({ ...base, kind: "FOLDER", maxViews: 1, expiresAt: expires, requireOtp: true, message: "Hi\u0007 there" });
    expect(folder.subject).toContain("shared a folder with you");
    expect(folder.text).toContain(`The link expires on ${expires.toUTCString()}.`);
    expect(folder.text).toContain("The link works once");
    expect(folder.text).toContain("one-time code");
    expect(folder.text).toContain('"Hi  there"');

    const request = shareLinkEmail({ ...base, kind: "REQUEST", maxViews: 3 });
    expect(request.subject).toContain('asked you to upload files to "Report');
    expect(request.text).toContain("Upload files: https://");
    expect(request.text).toContain("The link can be opened 3 times.");
  });

  it("puts the code in the OTP email subject and body", () => {
    const otp = shareOtpEmail("042917", "<b>doc</b>");
    expect(otp.subject).toBe("042917 is your Anticloud verification code");
    expect(otp.text).toContain('"<b>doc</b>" is 042917');
    expect(otp.html).toContain("&lt;b&gt;doc&lt;/b&gt;");
  });
});
