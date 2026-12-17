import { Readable } from "node:stream";
import { type NextRequest } from "next/server";
import type { Role } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth-context";
import { db } from "@/lib/db";
import { buildObjectKey, putObject, removeObject, abortIncompleteUpload } from "@/lib/storage";
import { getCachedAccess, hasMinimumLevel } from "@/lib/permissions";
import { REPLACE_RATE_LIMIT, checkRateLimit, replaceRateKey } from "@/lib/rate-limit";
import { mimeTypeSchema } from "@/lib/paths";
import { replaceFileContent } from "@/lib/versions";
import { assertWithinQuota, bustStorageUsage } from "@/lib/quota";
import { hashStream } from "@/lib/checksum";
import { resolveUploadMime } from "@/lib/file-sniff";
import { toApiError, statusFor } from "@/lib/result";
import { crossOriginRejection } from "@/lib/request-origin";
import { auditIpFrom } from "@/lib/client-ip";

export const runtime = "nodejs";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * PUT /api/files/[id]/replace
 *
 * Upload new content for an existing file. The new binary is written to a NEW
 * object key; the previous binary is kept as a `FileVersion` (plan/phase-13),
 * so a replace is always reversible. Rejects with 423 if the file is
 * read-only (superadmin bypasses).
 *
 * Required headers:
 *   Content-Length — byte size of the replacement body
 *
 * Optional headers:
 *   Content-Type  — new MIME type (defaults to current file MIME type)
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    // Excluded from proxy.ts (it would truncate the body at 10 MB), so the
    // CSRF origin check it applies to every other mutating route runs here.
    const rejected = crossOriginRejection(request);
    if (rejected) return rejected;

    const { id } = await params;

    const session = await getCurrentUser();
    if (!session) {
      return Response.json(
        { code: "UNAUTHORIZED", message: "Authentication required" },
        { status: 401 },
      );
    }

    const file = await db.file.findFirst({ where: { id, deletedAt: null } });
    if (!file) {
      return Response.json({ code: "NOT_FOUND", message: "Not found" }, { status: 404 });
    }

    const userRole = session.user.role as Role;
    const level = await getCachedAccess({ id: session.user.id, role: userRole }, id);
    // Editors (and above) may upload new content; the old binary stays in history.
    if (!level || !hasMinimumLevel(level, "EDITOR")) {
      // Return 404 to avoid confirming file existence to unauthorized callers.
      return Response.json({ code: "NOT_FOUND", message: "Not found" }, { status: 404 });
    }

    if (file.isReadOnly && userRole !== "SUPERADMIN") {
      return Response.json(
        { code: "READ_ONLY", message: "This file is read-only" },
        { status: 423 },
      );
    }

    const limit = await checkRateLimit(
      replaceRateKey(session.user.id),
      REPLACE_RATE_LIMIT.max,
      REPLACE_RATE_LIMIT.windowSeconds,
    );
    if (!limit.allowed) {
      return Response.json(
        { code: "RATE_LIMITED", message: "Too many uploads" },
        { status: 429, headers: { "Retry-After": String(limit.resetIn) } },
      );
    }

    const contentLengthRaw = request.headers.get("content-length");
    const size = contentLengthRaw ? parseInt(contentLengthRaw, 10) : NaN;
    // An empty replacement is valid content, same as an empty upload.
    if (!Number.isFinite(size) || size < 0) {
      return Response.json(
        { code: "BAD_REQUEST", message: "Content-Length header is required" },
        { status: 400 },
      );
    }
    if (size > MAX_UPLOAD_BYTES) {
      return Response.json(
        { code: "BAD_REQUEST", message: "File exceeds the 2 GiB upload limit" },
        { status: 400 },
      );
    }

    const body = request.body;
    if (!body && size > 0) {
      return Response.json(
        { code: "BAD_REQUEST", message: "Request body is empty" },
        { status: 400 },
      );
    }

    // The previous content stays in history, so the full new size counts
    // against the file owner's quota.
    await assertWithinQuota(file.ownerId, BigInt(size));

    const mime = mimeTypeSchema.safeParse(request.headers.get("content-type") ?? file.mimeType);
    const declaredMime = mime.success ? mime.data : file.mimeType;

    const { key: newKey } = buildObjectKey();
    const nodeStream = body
      ? Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
    // Client cancel / refresh: fail the stream so the partial upload is dropped.
    const onAbort = () => nodeStream.destroy(new Error("Upload aborted by client"));
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
    const hashing = hashStream(nodeStream);
    try {
      await putObject(newKey, hashing.stream, size, { "Content-Type": declaredMime });
    } catch (err) {
      await abortIncompleteUpload(newKey);
      throw err;
    }
    if (hashing.bytes() !== size) {
      await removeObject(newKey).catch(() => {});
      return Response.json(
        { code: "BAD_REQUEST", message: "Upload was incomplete. Please try again." },
        { status: 400 },
      );
    }
    const sha256 = hashing.digest();

    let version: number;
    let newMimeType = declaredMime;
    try {
      // Declared type checked against the content's magic bytes.
      newMimeType = resolveUploadMime(declaredMime, hashing.head());
      ({ version } = await replaceFileContent({
        fileId: id,
        newObjectKey: newKey,
        mimeType: newMimeType,
        size: BigInt(size),
        sha256,
        actorId: session.user.id,
      }));
    } catch (err) {
      // Never leave an orphaned object behind when the check or DB swap fails.
      await removeObject(newKey).catch(() => {});
      throw err;
    }

    await bustStorageUsage([file.ownerId]);
    const { invalidateUserSearchCache } = await import("@/lib/search");
    await invalidateUserSearchCache();

    const { recordAudit } = await import("@/lib/audit");
    await recordAudit({
      actorId: session.user.id,
      ip: auditIpFrom(request.headers),
      action: "file.replace",
      targetType: "file",
      targetId: id,
      metadata: {
        mimeType: newMimeType,
        size: size.toString(),
        previousVersion: file.version,
        version,
      },
    });

    const { notifyFileOwner } = await import("@/lib/notify");
    await notifyFileOwner(id, session.user, "FILE_UPDATE", (name) =>
      `${session.user.name} uploaded a new version (v${version}) of "${name}".`,
    ).catch(() => {});

    return Response.json({ id, version });
  } catch (err) {
    if (statusFor(err) >= 500) {
      console.error("[replace] Unexpected error during file replace:", err);
    }
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
