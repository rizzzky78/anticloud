import { Readable } from "node:stream";
import { type NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import { db } from "@/lib/db";
import { buildObjectKey, putObjectCompensated } from "@/lib/storage";
import { UPLOAD_RATE_LIMIT, checkRateLimit, uploadRateKey } from "@/lib/rate-limit";
import { AppError, toApiError, statusFor } from "@/lib/result";
import { displayNameSchema, folderPathSchema, mimeTypeSchema } from "@/lib/paths";
import { assertCanUpload } from "@/lib/folders";
import { assertWithinQuota, bustStorageUsage } from "@/lib/quota";
import { hashStream } from "@/lib/checksum";
import { resolveUploadMime } from "@/lib/file-sniff";
import { findDuplicates } from "@/lib/duplicates";
import { filePasswordSchema, hashFilePassword } from "@/lib/file-password";
import { crossOriginRejection } from "@/lib/request-origin";
import { auditIpFrom } from "@/lib/client-ip";
import { clamavEnabled } from "@/lib/env";
import { initialScanStatus, queueScan } from "@/lib/scan";
import type { Role } from "@prisma/client";

export const runtime = "nodejs";

// 2 GiB hard cap per request.
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;


const metaSchema = z.object({
  displayName: displayNameSchema,
  mimeType: mimeTypeSchema,
  folderPath: folderPathSchema,
  visibility: z.enum(["PUBLIC", "PRIVATE"]).default("PRIVATE"),
  // Optional access password (4-128 characters); absent/empty = none.
  password: filePasswordSchema.nullable().default(null),
  // Optional TTL: an ISO-8601 datetime in the future, or null for no expiry.
  expiresAt: z.iso
    .datetime()
    .nullable()
    .default(null)
    .refine((v) => v == null || new Date(v).getTime() > Date.now(), {
      message: "Expiration must be a future date",
    }),
});

/**
 * Header values cannot carry raw non-ASCII; clients send names URI-encoded.
 * Fall back to the raw value for clients that send plain ASCII.
 */
function decodeHeader(value: string | null): string | null {
  if (value == null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * POST /api/files/upload
 *
 * Accept a raw binary stream (application/octet-stream or any mime type).
 * Metadata is carried in headers so the body is never buffered to disk.
 *
 * Required headers:
 *   Content-Length    — byte size of the body (required for streaming to MinIO)
 *   X-Display-Name   — user-visible filename
 *
 * Optional headers:
 *   Content-Type     — MIME type (defaults to application/octet-stream)
 *   X-Folder-Path    — virtual folder path (defaults to /)
 *   X-Visibility     — PUBLIC | PRIVATE (defaults to PRIVATE)
 *   X-File-Password  — URI-encoded access password, 4-128 characters (optional)
 */
export async function POST(request: NextRequest) {
  try {
    // Excluded from proxy.ts (it would truncate the body at 10 MB), so the
    // CSRF origin check it applies to every other mutating route runs here.
    const rejected = crossOriginRejection(request);
    if (rejected) return rejected;

    const session = await getCurrentUser();
    if (!session) {
      return Response.json(
        { code: "UNAUTHORIZED", message: "Authentication required" },
        { status: 401 },
      );
    }

    // Sized for folder uploads of many small files (see lib/rate-limit.ts).
    const limitResult = await checkRateLimit(
      uploadRateKey(session.user.id),
      UPLOAD_RATE_LIMIT.max,
      UPLOAD_RATE_LIMIT.windowSeconds,
    );
    if (!limitResult.allowed) {
      return Response.json(
        { code: "RATE_LIMITED", message: "Too many uploads" },
        { status: 429, headers: { "Retry-After": String(limitResult.resetIn) } },
      );
    }

    const contentLengthRaw = request.headers.get("content-length");
    const size = contentLengthRaw ? parseInt(contentLengthRaw, 10) : NaN;
    // Empty files are valid (folder uploads often carry .gitkeep, __init__.py).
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

    const parsed = metaSchema.safeParse({
      displayName: decodeHeader(request.headers.get("x-display-name")),
      mimeType: request.headers.get("content-type") ?? "application/octet-stream",
      folderPath: decodeHeader(request.headers.get("x-folder-path")) ?? "/",
      visibility: request.headers.get("x-visibility") ?? "PRIVATE",
      password: decodeHeader(request.headers.get("x-file-password")) || null,
      expiresAt: request.headers.get("x-expires-at") || null,
    });
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join("; ");
      return Response.json({ code: "BAD_REQUEST", message: msg }, { status: 400 });
    }

    const body = request.body;
    if (!body && size > 0) {
      return Response.json(
        { code: "BAD_REQUEST", message: "Request body is empty" },
        { status: 400 },
      );
    }

    const { key, id } = buildObjectKey();
    const { displayName, mimeType: declaredMime, folderPath, visibility, expiresAt } = parsed.data;

    // Reject before streaming anything when the uploader is out of space.
    await assertWithinQuota(session.user.id, BigInt(size));

    // Folders owned by someone else only accept uploads from editors+.
    await assertCanUpload(
      { id: session.user.id, role: session.user.role as Role },
      folderPath,
    );
    const accessPasswordHash = parsed.data.password
      ? await hashFilePassword(parsed.data.password)
      : null;

    // Convert Web ReadableStream → Node.js Readable so MinIO can consume it.
    // The stream is never written to disk; it flows directly to object storage.
    const nodeStream = body
      ? Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0])
      : Readable.from([]);
    // Client cancel / refresh / tab close: fail the stream at once so storage
    // aborts the multipart upload and drops the parts already received.
    const onAbort = () => nodeStream.destroy(new Error("Upload aborted by client"));
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });

    // Hash while streaming: one pass, no buffering (plan/phase-23).
    const hashing = hashStream(nodeStream);
    let sha256 = "";
    let mimeType = declaredMime;
    const scanStatus = initialScanStatus();

    await putObjectCompensated(
      key,
      hashing.stream,
      size,
      { "Content-Type": declaredMime },
      async () => {
        // Integrity: the stored byte count must match the declared length.
        if (hashing.bytes() !== size) {
          throw AppError.badRequest("Upload was incomplete. Please try again.");
        }
        sha256 = hashing.digest();
        // The client-declared type is checked against the content's magic
        // bytes; a mismatch rejects the upload (the object is removed).
        mimeType = resolveUploadMime(declaredMime, hashing.head());

        await db.file.create({
          data: {
            id,
            ownerId: session.user.id,
            contentUploadedById: session.user.id,
            displayName,
            objectKey: key,
            mimeType,
            size: BigInt(size),
            sha256,
            scanStatus,
            folderPath,
            visibility,
            accessPasswordHash,
            expiresAt: expiresAt ? new Date(expiresAt) : null,
          },
        });
      },
    );

    // The file is stored and recorded. Follow-up work must not fail the
    // upload (or, worse, trigger the compensation above and orphan the row),
    // so each step is independent and only logged on failure.
    const { updateSearchVector, invalidateUserSearchCache } = await import("@/lib/search");
    const { queueThumbnail } = await import("@/lib/thumbnails");
    const { recordAudit } = await import("@/lib/audit");
    const followUps = await Promise.allSettled([
      bustStorageUsage([session.user.id]),
      // Populate the FTS searchVector so the file is findable immediately.
      updateSearchVector(id).then(() => invalidateUserSearchCache(session.user.id)),
      queueScan(key),
      /** With scanning on, the scan verdict queues the thumbnail instead. */
      clamavEnabled ? Promise.resolve() : queueThumbnail({ id, mimeType, size: BigInt(size), displayName }),
      recordAudit({
        actorId: session.user.id,
        ip: auditIpFrom(request.headers),
        action: "file.upload",
        targetType: "file",
        targetId: id,
        metadata: {
          displayName,
          mimeType,
          size: size.toString(),
          folderPath,
          visibility,
          passwordProtected: !!accessPasswordHash,
          expiresAt,
        },
      }),
    ]);
    for (const r of followUps) {
      if (r.status === "rejected") console.error(`[upload] Follow-up for ${id} failed:`, r.reason);
    }

    // Tell the uploader about identical files they can already see.
    const duplicates = await findDuplicates(
      { id: session.user.id, role: session.user.role as string },
      sha256,
      id,
      3,
    ).catch(() => []);

    return Response.json({ id, sha256, scanStatus, duplicates }, { status: 201 });
  } catch (err) {
    // AppErrors are expected/user-facing; anything else is an unexpected fault
    // (storage unreachable, bucket missing, DB constraint, …). Log those so the
    // real cause is visible instead of collapsing silently to a generic 500.
    if (statusFor(err) >= 500) {
      console.error("[upload] Unexpected error during file upload:", err);
    }
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
