"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import type { components } from "@/lib/api/schema";
import { folderPathSchema } from "@/lib/paths";
import { safeAction } from "@/lib/result";

/**
 * Share links (files, folders, file requests), email magic links and the public open / OTP
 * flow, thin wrappers over the Rust API (RUST_MIGRATION.md R7.4, R7.5, R12.2). Zod is a first
 * pass for the UX message only; Rust re-validates, authorizes, rate-limits, mails and audits,
 * and its error is returned as it is. The grant cookie of a successful open is relayed by
 * `lib/api/client.ts`.
 */

type LinkDto = components["schemas"]["ShareLinkItem"];
type ControlsBody = components["schemas"]["ControlsBody"];
type CreateBody = components["schemas"]["CreateShareLinkBody"];

const MAX_RECIPIENTS = 20;

export interface ShareLinkItem {
  id: string;
  kind: "FILE" | "FOLDER" | "REQUEST";
  url: string;
  label: string | null;
  folderPath: string | null;
  expiresAt: string | null;
  hasPassword: boolean;
  allowDownload: boolean;
  maxDownloads: number | null;
  downloadCount: number;
  maxViews: number | null;
  viewCount: number;
  recipientEmail: string | null;
  requireOtp: boolean;
  maxUploadBytes: string | null;
  allowedExtensions: string[];
  maxUploads: number | null;
  uploadCount: number;
  revokedAt: string | null;
  lastAccessAt: string | null;
  createdAt: string;
  createdBy: string | null;
}

export interface ShareActivityItem {
  id: string;
  event: "VIEW" | "DOWNLOAD" | "UPLOAD";
  ip: string | null;
  userAgent: string | null;
  detail: string | null;
  createdAt: string;
}

/** Rust's optional fields come back as `undefined`; the exported shape uses `null`. */
function toItem(l: LinkDto): ShareLinkItem {
  return {
    id: l.id,
    kind: l.kind,
    url: l.url,
    label: l.label ?? null,
    folderPath: l.folderPath ?? null,
    expiresAt: l.expiresAt ?? null,
    hasPassword: l.hasPassword,
    allowDownload: l.allowDownload,
    maxDownloads: l.maxDownloads ?? null,
    downloadCount: l.downloadCount,
    maxViews: l.maxViews ?? null,
    viewCount: l.viewCount,
    recipientEmail: l.recipientEmail ?? null,
    requireOtp: l.requireOtp,
    maxUploadBytes: l.maxUploadBytes ?? null,
    allowedExtensions: l.allowedExtensions,
    maxUploads: l.maxUploads ?? null,
    uploadCount: l.uploadCount,
    revokedAt: l.revokedAt ?? null,
    lastAccessAt: l.lastAccessAt ?? null,
    createdAt: l.createdAt,
    createdBy: l.createdBy ?? null,
  };
}

const futureDate = z.iso
  .datetime()
  .nullable()
  .refine((v) => v == null || new Date(v).getTime() > Date.now(), {
    message: "Expiry must be in the future",
  });

const passwordInput = z
  .string()
  .max(128)
  .transform((v) => (v.length > 0 ? v : null))
  .refine((v) => v === null || v.length >= 4, {
    message: "Password must be at least 4 characters",
  });

const countLimit = z.number().int().min(1).max(100_000).nullable();
const labelInput = z
  .string()
  .trim()
  .max(80)
  .transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, "") || null);

const extensionsInput = z
  .array(z.string())
  .max(30)
  .transform((list) =>
    Array.from(
      new Set(list.map((e) => e.trim().toLowerCase().replace(/^\.+/, "")).filter(Boolean)),
    ),
  )
  .refine((list) => list.every((e) => /^[a-z0-9]{1,10}$/.test(e)), {
    message: "File types must be extensions like pdf or jpg",
  });

const linkControls = {
  label: labelInput.optional(),
  expiresAt: futureDate.optional(),
  password: passwordInput.optional(),
  maxDownloads: countLimit.optional(),
  maxViews: countLimit.optional(),
  allowDownload: z.boolean().optional(),
};

const requestControls = {
  label: labelInput.optional(),
  expiresAt: futureDate.optional(),
  password: passwordInput.optional(),
  maxUploads: countLimit.optional(),
  maxUploadMb: z.number().int().min(1).max(2048).nullable().optional(),
  allowedExtensions: extensionsInput.optional(),
};

const createSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("FILE"), fileId: z.string().min(1), ...linkControls }),
  z.object({ kind: z.literal("FOLDER"), folderPath: folderPathSchema, ...linkControls }),
  z.object({ kind: z.literal("REQUEST"), folderPath: folderPathSchema, ...requestControls }),
]);

const listSchema = z.union([
  z.object({ fileId: z.string().min(1) }),
  z.object({ folderPath: folderPathSchema, kind: z.enum(["FOLDER", "REQUEST"]) }),
]);

/** The parsed controls of any schema above (fields a variant lacks are simply absent). */
type ParsedControls = {
  label?: string | null;
  expiresAt?: string | null;
  password?: string | null;
  maxDownloads?: number | null;
  maxViews?: number | null;
  allowDownload?: boolean;
  maxUploads?: number | null;
  maxUploadMb?: number | null;
  allowedExtensions?: string[];
};

/**
 * Zod output → Rust's `ControlsBody`. Zod turns a cleared label or password into `null`,
 * while Rust keeps a field sent as `null` and clears it on `""`, so clears go out as `""`.
 * Omitted fields stay omitted (kept on update).
 */
function controls(c: ParsedControls): ControlsBody {
  const clearable = (v: string | null | undefined) => (v === null ? "" : v);
  return {
    label: clearable(c.label),
    expiresAt: c.expiresAt,
    password: clearable(c.password),
    maxDownloads: c.maxDownloads,
    maxViews: c.maxViews,
    allowDownload: c.allowDownload,
    maxUploads: c.maxUploads,
    maxUploadMb: c.maxUploadMb,
    allowedExtensions: c.allowedExtensions,
  };
}

function createBody(input: z.infer<typeof createSchema>): CreateBody {
  if (input.kind === "FILE") return { ...controls(input), kind: "FILE", fileId: input.fileId };
  return { ...controls(input), kind: input.kind, folderPath: input.folderPath };
}

const linkIdSchema = z.object({ linkId: z.string().min(1) });

/** Share links of a file or folder (its managers only), newest first. */
export const listShareLinks = safeAction(async (payload: unknown): Promise<ShareLinkItem[]> => {
  const input = listSchema.parse(payload);
  const links =
    "fileId" in input
      ? await call(
          api.GET("/api/v1/files/{id}/share-links", { params: { path: { id: input.fileId } } }),
        )
      : await call(
          api.GET("/api/v1/share-links", {
            params: { query: { folderPath: input.folderPath, kind: input.kind } },
          }),
        );
  return links.map(toItem);
});

/** Recent access log of one link (newest first) for its managers. */
export const getShareLinkActivity = safeAction(async (payload: unknown): Promise<ShareActivityItem[]> => {
  const { linkId } = linkIdSchema.parse(payload);
  const rows = await call(
    api.GET("/api/v1/share-links/{id}/activity", { params: { path: { id: linkId } } }),
  );
  return rows.map((r) => ({
    id: r.id,
    event: r.event,
    ip: r.ip ?? null,
    userAgent: r.userAgent ?? null,
    detail: r.detail ?? null,
    createdAt: r.createdAt,
  }));
});

/** Create a share link for a file, a folder, or a file request into a folder. */
export const createShareLink = safeAction(async (payload: unknown): Promise<ShareLinkItem> => {
  const body = createBody(createSchema.parse(payload));
  return toItem(await call(api.POST("/api/v1/share-links", { body })));
});

const shareByEmailSchema = z.object({
  link: createSchema,
  emails: z
    .array(z.string().trim().toLowerCase().pipe(z.email("Enter valid email addresses").max(254)))
    .min(1, "Add at least one email address")
    .max(MAX_RECIPIENTS, `At most ${MAX_RECIPIENTS} recipients at a time`)
    .transform((list) => Array.from(new Set(list))),
  message: z
    .string()
    .max(1000)
    .optional()
    .transform((v) => v?.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim() || null),
  requireOtp: z.boolean().default(false),
});

/**
 * Send a personal magic link to each address: one link per recipient, so each
 * can be capped, tracked and revoked on its own. Recipients need no account.
 * A link whose email could not be delivered is deleted again.
 */
export const shareByEmail = safeAction(async (
  payload: unknown,
): Promise<{ sent: string[]; failed: string[]; failedReason?: string | null }> => {
  const input = shareByEmailSchema.parse(payload);
  return call(
    api.POST("/api/v1/share-links/email", {
      body: {
        link: createBody(input.link),
        emails: input.emails,
        message: input.message,
        requireOtp: input.requireOtp,
      },
    }),
  );
});

/** Email an existing magic link to its recipient again (same URL). */
export const resendShareEmail = safeAction(async (payload: unknown) => {
  const { linkId } = linkIdSchema.parse(payload);
  return call(
    api.POST("/api/v1/share-links/{id}/resend", { params: { path: { id: linkId } } }),
  );
});

const updateSchema = z.object({
  linkId: z.string().min(1),
  ...linkControls,
  maxUploads: countLimit.optional(),
  maxUploadMb: z.number().int().min(1).max(2048).nullable().optional(),
  allowedExtensions: extensionsInput.optional(),
});

/**
 * Change a link's controls. Omitted fields are kept; `password: ""` clears
 * the password. Changing the password signs out every browser that unlocked
 * the link.
 */
export const updateShareLink = safeAction(async (payload: unknown): Promise<ShareLinkItem> => {
  const { linkId, ...rest } = updateSchema.parse(payload);
  const link = await call(
    api.PATCH("/api/v1/share-links/{id}", {
      params: { path: { id: linkId } },
      body: controls(rest),
    }),
  );
  return toItem(link);
});

/** Replace a link's token: the old URL and every browser grant stop working. */
export const regenerateShareLink = safeAction(async (payload: unknown): Promise<ShareLinkItem> => {
  const { linkId } = linkIdSchema.parse(payload);
  return toItem(
    await call(
      api.POST("/api/v1/share-links/{id}/regenerate", { params: { path: { id: linkId } } }),
    ),
  );
});

/** Revoke a link: it stops working at once and cannot be re-enabled. */
export const revokeShareLink = safeAction(async (payload: unknown) => {
  const { linkId } = linkIdSchema.parse(payload);
  return call(api.DELETE("/api/v1/share-links/{id}", { params: { path: { id: linkId } } }));
});

const openSchema = z.object({
  token: z.string().min(1).max(128),
  password: z.string().max(128).optional(),
  code: z.string().regex(/^\d{6}$/).optional(),
});

/**
 * Unlock a password- or code-protected link in this browser. Rust answers `{ ok, message? }`
 * and, on success, a grant cookie that `lib/api/client.ts` re-issues to the browser.
 */
export const openShareLink = safeAction(async (
  payload: unknown,
): Promise<{ ok: boolean; message?: string }> => {
  const parsed = openSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { token, password, code } = parsed.data;
  const result = await call(
    api.POST("/api/s/{token}/open", {
      params: { path: { token } },
      body: { password: password ?? null, code: code ?? null },
    }),
  );
  return result.message == null ? { ok: result.ok } : { ok: result.ok, message: result.message };
});

/** Email a fresh one-time code to the recipient of an OTP-protected link. */
export const sendShareOtp = safeAction(async (payload: unknown): Promise<{ ok: boolean; message: string }> => {
  const parsed = z.object({ token: z.string().min(1).max(128) }).safeParse(payload);
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const result = await call(
    api.POST("/api/s/{token}/otp", { params: { path: { token: parsed.data.token } } }),
  );
  /** Rust always sends a message here; `""` only guards the optional DTO field. */
  return { ok: result.ok, message: result.message ?? "" };
});

/** Whether the server can send share emails (hides the email UI otherwise). */
export const getShareEmailEnabled = safeAction(async (): Promise<boolean> =>
  call(api.GET("/api/v1/share-links/email-enabled")),
);
