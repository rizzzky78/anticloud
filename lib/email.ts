import { createTransport, type Transporter } from "nodemailer";
import { env, emailEnabled } from "@/lib/env";
import { AppError } from "@/lib/result";

/**
 * Outgoing email. Configured by EMAIL_FROM plus RESEND_API_KEY (Resend HTTP
 * API) or SMTP_URL (any SMTP server). Callers check `emailEnabled` first;
 * sending while unconfigured is a user-facing error, not a crash.
 */

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Resend de-duplicates retries carrying the same key for 24 hours. */
  idempotencyKey?: string;
}

const globalForEmail = globalThis as unknown as { smtp: Transporter | undefined };

function smtp(): Transporter {
  if (!globalForEmail.smtp) globalForEmail.smtp = createTransport(env.SMTP_URL!);
  return globalForEmail.smtp;
}

async function sendWithResend(msg: EmailMessage): Promise<void> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
      ...(msg.idempotencyKey ? { "Idempotency-Key": msg.idempotencyKey } : {}),
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: [msg.to],
      subject: msg.subject,
      html: msg.html,
      text: msg.text,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Resend responded ${res.status}: ${detail.slice(0, 300)}`);
  }
}

/** Send one email. Throws a user-safe AppError when delivery fails. */
export async function sendEmail(msg: EmailMessage): Promise<void> {
  if (!emailEnabled) {
    throw AppError.badRequest("Email is not configured on this server");
  }
  try {
    if (env.RESEND_API_KEY) {
      await sendWithResend(msg);
    } else {
      await smtp().sendMail({
        from: env.EMAIL_FROM,
        to: msg.to,
        subject: msg.subject,
        html: msg.html,
        text: msg.text,
      });
    }
  } catch (err) {
    console.error("[email] delivery failed:", err);
    throw AppError.internal("The email could not be sent. Try again later.");
  }
}

// ─── Templates ───────────────────────────────────────────────────────────────

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Strip control characters and newlines from a header-bound value. */
function oneLine(value: string, max = 120): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function layout(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:24px 12px;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px">
<tr><td style="padding:28px 28px 8px;font-size:13px;font-weight:600;color:#71717a">Anticloud</td></tr>
<tr><td style="padding:8px 28px 28px;font-size:15px;line-height:1.55">${bodyHtml}</td></tr>
</table>
<p style="max-width:520px;margin:16px auto 0;font-size:12px;line-height:1.5;color:#a1a1aa">You received this because someone shared something with this address on Anticloud. If you did not expect it, you can ignore this email.</p>
</td></tr></table>
</body>
</html>`;
}

export interface ShareEmailInput {
  senderName: string;
  itemName: string;
  kind: "FILE" | "FOLDER" | "REQUEST";
  url: string;
  message: string | null;
  expiresAt: Date | null;
  maxViews: number | null;
  requireOtp: boolean;
}

/** "Alex shared a file with you" email carrying the magic link. */
export function shareLinkEmail(input: ShareEmailInput): Omit<EmailMessage, "to"> {
  const sender = oneLine(input.senderName, 80);
  const item = oneLine(input.itemName, 120);
  const action =
    input.kind === "REQUEST"
      ? `asked you to upload files to "${item}"`
      : `shared ${input.kind === "FOLDER" ? "a folder" : "a file"} with you: "${item}"`;
  const button = input.kind === "REQUEST" ? "Upload files" : "Open";

  const notes: string[] = [];
  if (input.expiresAt) notes.push(`The link expires on ${input.expiresAt.toUTCString()}.`);
  if (input.maxViews !== null) {
    notes.push(
      input.maxViews === 1
        ? "The link works once; after opening it stays available in that browser for 12 hours."
        : `The link can be opened ${input.maxViews} times.`,
    );
  }
  if (input.requireOtp) notes.push("You will be asked for a one-time code sent to this address.");
  notes.push("No account is needed. Do not forward this email: anyone with the link can use it.");

  const message = input.message ? oneLine(input.message, 1000) : null;
  const html = layout(
    `${sender} ${action}`,
    `<p style="margin:0 0 16px"><strong>${escapeHtml(sender)}</strong> ${escapeHtml(action)}</p>` +
      (message
        ? `<p style="margin:0 0 16px;padding:12px 14px;background:#f4f4f5;border-radius:8px;white-space:pre-wrap">${escapeHtml(message)}</p>`
        : "") +
      `<p style="margin:0 0 20px"><a href="${escapeHtml(input.url)}" style="display:inline-block;background:#18181b;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:8px;font-weight:600">${button}</a></p>` +
      `<p style="margin:0 0 8px;font-size:13px;color:#52525b">${notes.map(escapeHtml).join("<br>")}</p>` +
      `<p style="margin:0;font-size:12px;color:#a1a1aa;word-break:break-all">${escapeHtml(input.url)}</p>`,
  );
  const text = [
    `${sender} ${action}`,
    message ? `\n"${message}"\n` : "",
    `${button}: ${input.url}`,
    "",
    ...notes,
  ].join("\n");

  return { subject: oneLine(`${sender} ${action}`, 150), html, text };
}

/** One-time code email for an OTP-protected share link. */
export function shareOtpEmail(code: string, itemName: string): Omit<EmailMessage, "to"> {
  const item = oneLine(itemName, 120);
  const html = layout(
    "Your verification code",
    `<p style="margin:0 0 12px">Use this code to open "${escapeHtml(item)}":</p>` +
      `<p style="margin:0 0 16px;font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p>` +
      `<p style="margin:0;font-size:13px;color:#52525b">The code expires in 10 minutes. If you did not try to open a shared link, ignore this email.</p>`,
  );
  const text = `Your Anticloud verification code for "${item}" is ${code}.\nIt expires in 10 minutes. If you did not request it, ignore this email.`;
  return { subject: `${code} is your Anticloud verification code`, html, text };
}
