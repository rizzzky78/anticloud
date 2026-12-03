import { describe, expect, it } from "vitest";
import { shareLinkEmail, shareOtpEmail, type ShareEmailInput } from "@/lib/email";

const base: ShareEmailInput = {
  senderName: "Alex",
  itemName: "Q3 report.pdf",
  kind: "FILE",
  url: "https://cloud.example.com/s/abc",
  message: null,
  expiresAt: null,
  maxViews: null,
  requireOtp: false,
};

describe("lib/email templates", () => {
  describe("shareLinkEmail", () => {
    it.each([
      ["FILE", `Alex shared a file with you: "Q3 report.pdf"`, "Open"],
      ["FOLDER", `Alex shared a folder with you: "Q3 report.pdf"`, "Open"],
      ["REQUEST", `Alex asked you to upload files to "Q3 report.pdf"`, "Upload files"],
    ] as const)("words a %s share and its button", (kind, subject, button) => {
      const mail = shareLinkEmail({ ...base, kind });
      expect(mail.subject).toBe(subject);
      expect(mail.text.split("\n")[0]).toBe(subject);
      expect(mail.text).toContain(`${button}: ${base.url}`);
      expect(mail.html).toContain(`>${button}</a>`);
      expect(mail.html).toContain(`href="${base.url}"`);
    });

    it("always warns not to forward and needs no account", () => {
      const mail = shareLinkEmail(base);
      expect(mail.text).toContain("No account is needed. Do not forward this email: anyone with the link can use it.");
      expect(mail.text).not.toContain("expires");
      expect(mail.text).not.toContain("one-time code");
    });

    it("lists expiry, view cap and OTP notes", () => {
      const expiresAt = new Date("2026-07-01T10:00:00.000Z");
      const mail = shareLinkEmail({ ...base, expiresAt, maxViews: 3, requireOtp: true });
      expect(mail.text).toContain(`The link expires on ${expiresAt.toUTCString()}.`);
      expect(mail.text).toContain("The link can be opened 3 times.");
      expect(mail.text).toContain("You will be asked for a one-time code sent to this address.");
    });

    it("explains single-use links", () => {
      expect(shareLinkEmail({ ...base, maxViews: 1 }).text).toContain(
        "The link works once; after opening it stays available in that browser for 12 hours.",
      );
    });

    it("includes the personal message quoted in text and escaped in HTML", () => {
      const mail = shareLinkEmail({ ...base, message: "See <b>this</b> & reply" });
      expect(mail.text).toContain(`"See <b>this</b> & reply"`);
      expect(mail.html).toContain("See &lt;b&gt;this&lt;/b&gt; &amp; reply");
      expect(mail.html).not.toContain("<b>this</b>");
    });

    it("escapes HTML in sender, item and URL", () => {
      const mail = shareLinkEmail({
        ...base,
        senderName: `<img src=x onerror="alert(1)">`,
        itemName: `a'b"c<script>`,
        url: `https://x.example/s/a"onmouseover="alert(1)`,
      });
      expect(mail.html).not.toContain("<img src=x");
      expect(mail.html).not.toContain("<script>");
      expect(mail.html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
      expect(mail.html).toContain("a&#39;b&quot;c&lt;script&gt;");
      expect(mail.html).toContain(`href="https://x.example/s/a&quot;onmouseover=&quot;alert(1)"`);
    });

    it("strips control characters and newlines from header-bound values (no header injection)", () => {
      const mail = shareLinkEmail({ ...base, senderName: "Eve\r\nBcc: victim@example.com", itemName: "x\u0000y" });
      expect(mail.subject).not.toMatch(/[\r\n\u0000]/);
      expect(mail.subject).toBe(`Eve Bcc: victim@example.com shared a file with you: "x y"`);
    });

    it("truncates long sender (80), item (120) and subject (150)", () => {
      const mail = shareLinkEmail({ ...base, senderName: "s".repeat(500), itemName: "i".repeat(500) });
      expect(mail.subject).toHaveLength(150);
      expect(mail.subject.startsWith("s".repeat(80) + " shared")).toBe(true);
      expect(mail.text).toContain(`"${"i".repeat(120)}"`);
      expect(mail.text).not.toContain("i".repeat(121));
    });

    it("truncates the message to 1000 characters", () => {
      const mail = shareLinkEmail({ ...base, message: "m".repeat(2000) });
      expect(mail.text).toContain("m".repeat(1000));
      expect(mail.text).not.toContain("m".repeat(1001));
    });

    it("produces a complete HTML document", () => {
      const { html } = shareLinkEmail(base);
      expect(html.startsWith("<!doctype html>")).toBe(true);
      expect(html.trimEnd().endsWith("</html>")).toBe(true);
      expect(html).toContain(`<title>Alex shared a file with you: &quot;Q3 report.pdf&quot;</title>`);
    });
  });

  describe("shareOtpEmail", () => {
    it("puts the code in subject, text and HTML", () => {
      const mail = shareOtpEmail("012345", "Plans.pdf");
      expect(mail.subject).toBe("012345 is your Anticloud verification code");
      expect(mail.text).toBe(
        `Your Anticloud verification code for "Plans.pdf" is 012345.\nIt expires in 10 minutes. If you did not request it, ignore this email.`,
      );
      expect(mail.html).toContain(">012345</p>");
      expect(mail.html).toContain(`open "Plans.pdf"`);
    });

    it("escapes and flattens the item name", () => {
      const mail = shareOtpEmail("000000", "<b>\nx</b>");
      expect(mail.html).toContain("&lt;b&gt; x&lt;/b&gt;");
      expect(mail.text).toContain(`"<b> x</b>"`);
    });
  });
});
