"use server";

import { z } from "zod";
import { cookies } from "next/headers";
import type { Prisma, Role, ShareLink } from "@prisma/client";
import { db } from "@/lib/db";
import { getRequestOrigin } from "@/lib/request-origin";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { requireAccess } from "@/lib/permissions";
import { assertWriteAccess } from "@/lib/file-access";
import { checkRateLimit, isThrottled, recordFailure } from "@/lib/rate-limit";
import { recordAudit } from "@/lib/audit";
import { folderPathSchema } from "@/lib/paths";
import { folderName, getFolderAccess } from "@/lib/folders";
import { emailEnabled } from "@/lib/env";
import { sendEmail, shareLinkEmail, shareOtpEmail } from "@/lib/email";
import {
  GRANT_COOKIE_MAX_AGE,
  clientIp,
  consumeShareView,
  getShareAccess,
  grantCookieName,
  grantCookieValue,
  hashSharePassword,
  hashShareToken,
  issueShareOtp,
  maskEmail,
  mintShareToken,
  recordShareAccess,
  shareUrl,
  verifyShareOtp,
  verifySharePassword,
} from "@/lib/share-links";

const MAX_ACTIVE_LINKS_PER_TARGET = 50;
const MB = 1024 * 1024;

type SessionUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>["user"];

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

type LinkRow = ShareLink & {
  createdBy: { name: string } | null;
  folder: { path: string } | null;
};

function toItem(origin: string, l: LinkRow): ShareLinkItem {
  return {
    id: l.id,
    kind: l.kind,
    url: shareUrl(origin, l),
    label: l.label,
    folderPath: l.folder?.path ?? null,
    expiresAt: l.expiresAt?.toISOString() ?? null,
    hasPassword: !!l.passwordHash,
    allowDownload: l.allowDownload,
    maxDownloads: l.maxDownloads,
    downloadCount: l.downloadCount,
    maxViews: l.maxViews,
    viewCount: l.viewCount,
    recipientEmail: l.recipientEmail,
    requireOtp: l.requireOtp,
    maxUploadBytes: l.maxUploadBytes?.toString() ?? null,
    allowedExtensions: l.allowedExtensions,
    maxUploads: l.maxUploads,
    uploadCount: l.uploadCount,
    revokedAt: l.revokedAt?.toISOString() ?? null,
    lastAccessAt: l.lastAccessAt?.toISOString() ?? null,
    createdAt: l.createdAt.toISOString(),
    createdBy: l.createdBy?.name ?? null,
  };
}

const ITEM_INCLUDE = {
  createdBy: { select: { name: true } },
  folder: { select: { path: true } },
} as const;

async function requireSession() {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();
  return session;
}

function accessUser(user: SessionUser) {
  return { id: user.id, role: user.role as Role };
}

// ─── Authorization ───────────────────────────────────────────────────────────

/**
 * Folder links need a Folder row (renames and deletes follow it). Managers of
 * a legacy, row-less folder get one created and owned by them, exactly as
 * folder sharing does; otherwise the row must already exist.
 */
async function folderForLinks(user: SessionUser, path: string, kind: "FOLDER" | "REQUEST") {
  if (path === "/") throw AppError.badRequest("Choose a folder other than the root");
  const access = await getFolderAccess(accessUser(user), path);
  const allowed = kind === "FOLDER" ? access.canManage : access.canManage || access.canUpload;
  if (!allowed) throw AppError.forbidden("You cannot share this folder");
  if (!access.exists && !access.canManage) {
    throw AppError.forbidden("Only the folder's manager can create links for it");
  }
  return db.folder.upsert({
    where: { path },
    update: {},
    create: { path, name: folderName(path), ownerId: user.id },
    select: { id: true, path: true },
  });
}

/** Throw unless the caller may manage this existing link. */
async function assertLinkManager(
  user: SessionUser,
  link: Pick<ShareLink, "kind" | "fileId" | "createdById"> & { folder: { path: string } | null },
) {
  if (link.kind === "FILE") {
    if (!link.fileId) throw AppError.notFound("Link not found");
    await requireAccess(accessUser(user), link.fileId, "ADMIN");
    return;
  }
  if (!link.folder) throw AppError.notFound("Link not found");
  const access = await getFolderAccess(accessUser(user), link.folder.path);
  if (access.canManage) return;
  if (link.kind === "REQUEST" && link.createdById === user.id && access.canUpload) return;
  throw AppError.forbidden("You cannot manage this link");
}

async function loadManagedLink(user: SessionUser, linkId: string) {
  const link = await db.shareLink.findUnique({ where: { id: linkId }, include: ITEM_INCLUDE });
  if (!link) throw AppError.notFound("Link not found");
  await assertLinkManager(user, link);
  return link;
}

// ─── Inputs ──────────────────────────────────────────────────────────────────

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

// ─── Queries ─────────────────────────────────────────────────────────────────

/** Share links of a file or folder (its managers only), newest first. */
export const listShareLinks = safeAction(async (payload: unknown): Promise<ShareLinkItem[]> => {
  const session = await requireSession();
  const input = listSchema.parse(payload);

  let where: Prisma.ShareLinkWhereInput;
  if ("fileId" in input) {
    await requireAccess(accessUser(session.user), input.fileId, "ADMIN");
    where = { fileId: input.fileId, kind: "FILE" };
  } else {
    const access = await getFolderAccess(accessUser(session.user), input.folderPath);
    if (!access.exists) return [];
    if (!access.canManage && !(input.kind === "REQUEST" && access.canUpload)) {
      throw AppError.forbidden("You cannot view this folder's links");
    }
    where = {
      folder: { path: input.folderPath },
      kind: input.kind,
      // Uploaders who are not managers only see their own requests.
      ...(access.canManage ? {} : { createdById: session.user.id }),
    };
  }

  const links = await db.shareLink.findMany({
    where,
    orderBy: { createdAt: "desc" },
    take: 200,
    include: ITEM_INCLUDE,
  });
  const origin = await getRequestOrigin();
  return links.map((l) => toItem(origin, l));
});

export interface ShareActivityItem {
  id: string;
  event: "VIEW" | "DOWNLOAD" | "UPLOAD";
  ip: string | null;
  userAgent: string | null;
  detail: string | null;
  createdAt: string;
}

/** Recent access log of one link (newest first) for its managers. */
export const getShareLinkActivity = safeAction(async (payload: unknown): Promise<ShareActivityItem[]> => {
  const session = await requireSession();
  const { linkId } = z.object({ linkId: z.string().min(1) }).parse(payload);
  await loadManagedLink(session.user, linkId);

  const rows = await db.shareLinkAccess.findMany({
    where: { linkId },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return rows.map((r) => ({
    id: r.id,
    event: r.event,
    ip: r.ip,
    userAgent: r.userAgent,
    detail: r.detail,
    createdAt: r.createdAt.toISOString(),
  }));
});

// ─── Mutations ───────────────────────────────────────────────────────────────

async function assertUnderLinkCap(where: Prisma.ShareLinkWhereInput) {
  const active = await db.shareLink.count({
    where: {
      ...where,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
  });
  if (active >= MAX_ACTIVE_LINKS_PER_TARGET) {
    throw AppError.badRequest(`At most ${MAX_ACTIVE_LINKS_PER_TARGET} active links are allowed here`);
  }
}

type CreateInput = z.infer<typeof createSchema>;

/** Authorize the target, then create one link (audited). */
async function createLinkFor(
  user: SessionUser,
  input: CreateInput,
  email: { recipientEmail: string; requireOtp: boolean } | null = null,
) {
  let target: { fileId: string | null; folderId: string | null; targetId: string; name: string };
  if (input.kind === "FILE") {
    const file = await assertWriteAccess(user, input.fileId);
    if (file.isMentionRestricted) {
      throw AppError.badRequest("Mention-restricted files cannot be shared by link");
    }
    target = { fileId: file.id, folderId: null, targetId: file.id, name: file.displayName };
  } else {
    const folder = await folderForLinks(user, input.folderPath, input.kind);
    target = {
      fileId: null,
      folderId: folder.id,
      targetId: folder.path,
      name: folderName(folder.path),
    };
  }
  await assertUnderLinkCap(
    target.fileId ? { fileId: target.fileId } : { folderId: target.folderId, kind: input.kind },
  );

  const common = {
    kind: input.kind,
    fileId: target.fileId,
    folderId: target.folderId,
    ...mintShareToken(),
    label: input.label ?? null,
    createdById: user.id,
    expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    passwordHash: input.password ? await hashSharePassword(input.password) : null,
    recipientEmail: email?.recipientEmail ?? null,
    requireOtp: email?.requireOtp ?? false,
  };
  const link = await db.shareLink.create({
    data:
      input.kind === "REQUEST"
        ? {
            ...common,
            maxUploads: input.maxUploads ?? null,
            maxUploadBytes: input.maxUploadMb ? BigInt(input.maxUploadMb * MB) : null,
            allowedExtensions: input.allowedExtensions ?? [],
          }
        : {
            ...common,
            maxDownloads: input.maxDownloads ?? null,
            maxViews: input.maxViews ?? null,
            allowDownload: input.allowDownload ?? true,
          },
    include: ITEM_INCLUDE,
  });

  await recordAudit({
    actorId: user.id,
    action: "share_link.create",
    targetType: input.kind === "FILE" ? "file" : "folder",
    targetId: target.targetId,
    metadata: {
      linkId: link.id,
      kind: link.kind,
      expiresAt: link.expiresAt?.toISOString() ?? null,
      passwordProtected: !!link.passwordHash,
      maxDownloads: link.maxDownloads,
      maxViews: link.maxViews,
      allowDownload: link.allowDownload,
      maxUploads: link.maxUploads,
      emailed: !!link.recipientEmail,
      requireOtp: link.requireOtp,
    },
  });
  return { link, targetName: target.name };
}

/** Create a share link for a file, a folder, or a file request into a folder. */
export const createShareLink = safeAction(async (payload: unknown): Promise<ShareLinkItem> => {
  const session = await requireSession();
  const { link } = await createLinkFor(session.user, createSchema.parse(payload));
  return toItem(await getRequestOrigin(), link);
});

// ─── Share by email (magic links) ────────────────────────────────────────────

const MAX_RECIPIENTS = 20;
const EMAILS_PER_HOUR = 100;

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

type EmailLink = Pick<
  ShareLink,
  "id" | "kind" | "token" | "tokenNonce" | "expiresAt" | "maxViews" | "requireOtp"
>;

async function deliverShareEmail(
  senderName: string,
  recipient: string,
  link: EmailLink,
  targetName: string,
  message: string | null,
  origin: string,
) {
  await sendEmail({
    to: recipient,
    idempotencyKey: `share-${link.id}-${link.token.slice(0, 16)}`,
    ...shareLinkEmail({
      senderName,
      itemName: targetName,
      kind: link.kind,
      url: shareUrl(origin, link),
      message,
      expiresAt: link.expiresAt,
      maxViews: link.maxViews,
      requireOtp: link.requireOtp,
    }),
  });
}

/**
 * Send a personal magic link to each address: one link per recipient, so each
 * can be capped, tracked and revoked on its own. Recipients need no account.
 * A link whose email could not be delivered is deleted again.
 */
export const shareByEmail = safeAction(async (
  payload: unknown,
): Promise<{ sent: string[]; failed: string[] }> => {
  const session = await requireSession();
  if (!emailEnabled) throw AppError.badRequest("Email is not configured on this server");
  const input = shareByEmailSchema.parse(payload);

  const origin = await getRequestOrigin();
  const sent: string[] = [];
  const failed: string[] = [];
  for (const email of input.emails) {
    const limit = await checkRateLimit(`share-email:${session.user.id}`, EMAILS_PER_HOUR, 3600);
    if (!limit.allowed) {
      failed.push(email);
      continue;
    }
    const { link, targetName } = await createLinkFor(session.user, input.link, {
      recipientEmail: email,
      requireOtp: input.requireOtp,
    });
    try {
      await deliverShareEmail(session.user.name, email, link, targetName, input.message, origin);
      sent.push(email);
    } catch {
      await db.shareLink.delete({ where: { id: link.id } }).catch(() => {});
      failed.push(email);
    }
  }
  return { sent, failed };
});

/** Email an existing magic link to its recipient again (same URL). */
export const resendShareEmail = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  if (!emailEnabled) throw AppError.badRequest("Email is not configured on this server");
  const { linkId } = z.object({ linkId: z.string().min(1) }).parse(payload);
  const link = await loadManagedLink(session.user, linkId);
  if (!link.recipientEmail) throw AppError.badRequest("This link was not shared by email");
  if (link.revokedAt) throw AppError.badRequest("This link has been revoked");

  const limit = await checkRateLimit(`share-email:${session.user.id}`, EMAILS_PER_HOUR, 3600);
  if (!limit.allowed) throw AppError.rateLimited("Too many emails sent. Try again later.");

  const name =
    link.kind === "FILE" && link.fileId
      ? ((await db.file.findUnique({ where: { id: link.fileId }, select: { displayName: true } }))
          ?.displayName ?? "a file")
      : folderName(link.folder?.path ?? "/");
  await deliverShareEmail(
    session.user.name,
    link.recipientEmail,
    link,
    name,
    null,
    await getRequestOrigin(),
  );
  return { linkId: link.id };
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
  const session = await requireSession();
  const input = updateSchema.parse(payload);
  const link = await loadManagedLink(session.user, input.linkId);
  if (link.revokedAt) throw AppError.badRequest("A revoked link cannot be changed");

  const data: Prisma.ShareLinkUpdateInput = {};
  if (input.label !== undefined) data.label = input.label;
  if (input.expiresAt !== undefined) data.expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
  if (input.password !== undefined) {
    data.passwordHash = input.password ? await hashSharePassword(input.password) : null;
  }
  if (link.kind === "REQUEST") {
    if (input.maxUploads !== undefined) data.maxUploads = input.maxUploads;
    if (input.maxUploadMb !== undefined) {
      data.maxUploadBytes = input.maxUploadMb ? BigInt(input.maxUploadMb * MB) : null;
    }
    if (input.allowedExtensions !== undefined) data.allowedExtensions = input.allowedExtensions;
  } else {
    if (input.maxDownloads !== undefined) data.maxDownloads = input.maxDownloads;
    if (input.maxViews !== undefined) data.maxViews = input.maxViews;
    if (input.allowDownload !== undefined) data.allowDownload = input.allowDownload;
  }

  const updated = await db.shareLink.update({ where: { id: link.id }, data, include: ITEM_INCLUDE });
  await recordAudit({
    actorId: session.user.id,
    action: "share_link.update",
    targetType: link.kind === "FILE" ? "file" : "folder",
    targetId: link.fileId ?? link.folder?.path ?? null,
    metadata: {
      linkId: link.id,
      changed: Object.keys(data),
    },
  });
  return toItem(await getRequestOrigin(), updated);
});

/** Replace a link's token: the old URL and every browser grant stop working. */
export const regenerateShareLink = safeAction(async (payload: unknown): Promise<ShareLinkItem> => {
  const session = await requireSession();
  const { linkId } = z.object({ linkId: z.string().min(1) }).parse(payload);
  const link = await loadManagedLink(session.user, linkId);
  if (link.revokedAt) throw AppError.badRequest("A revoked link cannot be regenerated");

  const updated = await db.shareLink.update({
    where: { id: link.id },
    data: mintShareToken(),
    include: ITEM_INCLUDE,
  });
  await recordAudit({
    actorId: session.user.id,
    action: "share_link.regenerate",
    targetType: link.kind === "FILE" ? "file" : "folder",
    targetId: link.fileId ?? link.folder?.path ?? null,
    metadata: { linkId: link.id },
  });
  return toItem(await getRequestOrigin(), updated);
});

/** Revoke a share link immediately. */
export const revokeShareLink = safeAction(async (payload: unknown) => {
  const session = await requireSession();
  const { linkId } = z.object({ linkId: z.string().min(1) }).parse(payload);
  const link = await loadManagedLink(session.user, linkId);

  if (!link.revokedAt) {
    await db.shareLink.update({ where: { id: link.id }, data: { revokedAt: new Date() } });
    await recordAudit({
      actorId: session.user.id,
      action: "share_link.revoke",
      targetType: link.kind === "FILE" ? "file" : "folder",
      targetId: link.fileId ?? link.folder?.path ?? null,
      metadata: { linkId: link.id },
    });
  }
  return { linkId: link.id };
});

// ─── Public (no session) ─────────────────────────────────────────────────────

const openSchema = z.object({
  token: z.string().min(1).max(128),
  password: z.string().max(128).optional(),
  code: z.string().regex(/^\d{6}$/).optional(),
});

/**
 * Open a gated share link (password and/or view cap) in this browser.
 * Verifies every gate, consumes one view and sets the grant cookie.
 * Rate-limited per link and client IP, and per link across all clients
 * (wrong passwords only) since addresses can rotate.
 */
export const openShareLink = safeAction(async (
  payload: unknown,
): Promise<{ ok: boolean; message?: string }> => {
  const parsed = openSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, message: "Invalid request." };
  const { token, password, code } = parsed.data;

  const ip = await clientIp();
  const limit = await checkRateLimit(`share-open:${hashShareToken(token)}:${ip}`, 10, 300);
  if (!limit.allowed) {
    return { ok: false, message: "Too many attempts. Try again in a few minutes." };
  }

  const access = await getShareAccess(token);
  if (!access.ok) return { ok: false, message: "This link is no longer available." };
  if (access.granted) return { ok: true };
  const { link } = access;

  if (link.passwordHash) {
    const failKey = `share-unlock-fail:${link.id}`;
    if (await isThrottled(failKey, 30, 15 * 60)) {
      return { ok: false, message: "Too many attempts. Try again in a few minutes." };
    }
    if (!password || !(await verifySharePassword(password, link.passwordHash))) {
      await recordFailure(failKey, 15 * 60);
      await recordAudit({
        actorId: null,
        action: "share_link.unlock_failed",
        targetType: link.fileId ? "file" : "folder",
        targetId: link.fileId ?? null,
        metadata: { linkId: link.id },
      });
      return { ok: false, message: "Incorrect password." };
    }
  }

  if (link.requireOtp) {
    if (!code) return { ok: false, message: "Enter the code sent to your email." };
    // Each new code resets its own 5 tries; this caps wrong codes per link
    // across every code issued, so requesting fresh codes buys no extra guesses.
    const otpFailKey = `share-otp-fail:${link.id}`;
    if (await isThrottled(otpFailKey, 15, 60 * 60)) {
      return { ok: false, message: "Too many wrong codes. Try again later." };
    }
    const result = await verifyShareOtp(link.id, code);
    if (result === "invalid" || result === "locked") {
      await recordFailure(otpFailKey, 60 * 60);
      await recordAudit({
        actorId: null,
        action: "share_link.otp_failed",
        targetType: link.fileId ? "file" : "folder",
        targetId: link.fileId ?? link.folder?.path ?? null,
        metadata: { linkId: link.id },
      });
    }
    if (result !== "ok") {
      const messages = {
        invalid: "That code is not correct.",
        locked: "Too many wrong codes. Request a new one.",
        expired: "The code has expired. Request a new one.",
      } as const;
      return { ok: false, message: messages[result] };
    }
  }

  if (!(await consumeShareView(link))) {
    return { ok: false, message: "This link has been opened the maximum number of times." };
  }

  const cookieStore = await cookies();
  cookieStore.set(grantCookieName(link.id), grantCookieValue(link), {
    httpOnly: true,
    sameSite: "lax",
    secure: (await getRequestOrigin()).startsWith("https://"),
    path: "/",
    maxAge: GRANT_COOKIE_MAX_AGE,
  });
  await recordShareAccess(link, "VIEW");
  return { ok: true };
});

/**
 * Email a one-time code to the recipient of an OTP-protected link. Public:
 * the code only ever goes to the address the owner chose, and sending is
 * rate-limited per link and per client.
 */
export const sendShareOtp = safeAction(async (payload: unknown): Promise<{ ok: boolean; message: string }> => {
  const parsed = z.object({ token: z.string().min(1).max(128) }).safeParse(payload);
  if (!parsed.success) return { ok: false, message: "Invalid request." };

  const access = await getShareAccess(parsed.data.token);
  if (!access.ok || !access.link.requireOtp || !access.link.recipientEmail) {
    return { ok: false, message: "This link is no longer available." };
  }
  const { link } = access;
  const recipient = access.link.recipientEmail;

  const ip = await clientIp();
  const perClient = await checkRateLimit(`share-otp:${link.id}:${ip}`, 3, 600);
  const perLink = await checkRateLimit(`share-otp:${link.id}`, 6, 3600);
  if (!perClient.allowed || !perLink.allowed) {
    return { ok: false, message: "Too many codes requested. Try again later." };
  }

  const code = await issueShareOtp(link.id);
  const name =
    link.kind === "FILE" ? (link.file?.displayName ?? "a file") : (link.folder?.name ?? "a folder");
  try {
    await sendEmail({ to: recipient, ...shareOtpEmail(code, name) });
  } catch {
    return { ok: false, message: "The code could not be sent. Try again later." };
  }
  return { ok: true, message: `We sent a 6-digit code to ${maskEmail(recipient)}.` };
});

/** Whether this server can send share emails (drives the share dialog). */
export const getShareEmailEnabled = safeAction(async (): Promise<boolean> => {
  await requireSession();
  return emailEnabled;
});
