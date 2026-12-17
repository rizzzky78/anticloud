import { Readable } from "node:stream";
import { type NextRequest } from "next/server";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { buildObjectKey, putObjectCompensated } from "@/lib/storage";
import { TOKEN_ROUTE_RATE_LIMIT, checkRateLimit, tokenRouteRateKey } from "@/lib/rate-limit";
import { crossOriginRejection } from "@/lib/request-origin";
import { auditIpFrom } from "@/lib/client-ip";
import { AppError, toApiError, statusFor } from "@/lib/result";
import { displayNameSchema, mimeTypeSchema } from "@/lib/paths";
import { assertCanUpload } from "@/lib/folders";
import { assertWithinQuota, bustStorageUsage } from "@/lib/quota";
import { hashStream } from "@/lib/checksum";
import { mimeForExtension, resolveUploadMime } from "@/lib/file-sniff";
import { recordAudit } from "@/lib/audit";
import { clamavEnabled } from "@/lib/env";
import { initialScanStatus, queueScan } from "@/lib/scan";
import { clientIp, getShareAccess, recordShareAccess } from "@/lib/share-links";

export const runtime = "nodejs";

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // same hard cap as /api/files/upload
const UPLOADS_PER_WINDOW = 30;
const UPLOAD_WINDOW_SECONDS = 600;
// Per link across all clients: rotating addresses cannot flood the folder.
const LINK_UPLOADS_PER_WINDOW = 100;

function decodeHeader(value: string | null): string | null {
  if (value == null) return null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * POST /api/s/[token]/upload
 *
 * Anonymous upload into the folder of a REQUEST share link. The body is the
 * raw file stream (never buffered). Enforced server-side: the link's grant,
 * expiry, upload count, per-file size cap and allowed extensions; the link
 * creator's live right to add files to the folder and their storage quota
 * (uploads are owned by, and count against, the creator).
 *
 * Headers: Content-Length (required), X-Display-Name (URI-encoded, required),
 * Content-Type, X-Uploader-Name (URI-encoded, optional, shown to the owner).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  let reservedLinkId: string | null = null;
  try {
    // Excluded from proxy.ts (it would truncate the body at 10 MB), so its
    // CSRF origin check and anonymous token-route throttle run here.
    const rejected = crossOriginRejection(request);
    if (rejected) return rejected;
    const routeLimit = await checkRateLimit(
      tokenRouteRateKey(await clientIp()),
      TOKEN_ROUTE_RATE_LIMIT.max,
      TOKEN_ROUTE_RATE_LIMIT.windowSeconds,
    ).catch(() => null); // fails open like the proxy: Redis down must not take links down
    if (routeLimit && !routeLimit.allowed) {
      return Response.json(
        { code: "RATE_LIMITED", message: "Too many requests" },
        { status: 429, headers: { "Retry-After": String(routeLimit.resetIn) } },
      );
    }

    const { token } = await params;
    const access = await getShareAccess(token);
    if (!access.ok) {
      throw access.reason === "not_found"
        ? AppError.notFound("This upload link is not available")
        : AppError.badRequest("This upload link is no longer accepting files");
    }
    if (!access.granted) throw AppError.unauthorized("Open the link before uploading");
    const { link } = access;
    if (link.kind !== "REQUEST" || !link.folder) throw AppError.notFound("Not an upload link");
    if (!link.createdBy) throw AppError.badRequest("This upload link is no longer accepting files");

    const limit = await checkRateLimit(
      `share-upload:${link.id}:${await clientIp()}`,
      UPLOADS_PER_WINDOW,
      UPLOAD_WINDOW_SECONDS,
    );
    const linkLimit = await checkRateLimit(
      `share-upload:${link.id}`,
      LINK_UPLOADS_PER_WINDOW,
      UPLOAD_WINDOW_SECONDS,
    );
    if (!limit.allowed || !linkLimit.allowed) {
      throw AppError.rateLimited("Too many uploads. Try again in a few minutes.");
    }

    const size = parseInt(request.headers.get("content-length") ?? "", 10);
    if (!Number.isFinite(size) || size <= 0) throw AppError.badRequest("The file is empty");
    const cap = link.maxUploadBytes !== null ? Number(link.maxUploadBytes) : MAX_UPLOAD_BYTES;
    if (size > Math.min(cap, MAX_UPLOAD_BYTES)) {
      throw AppError.badRequest("The file is larger than this link allows");
    }

    const nameResult = displayNameSchema.safeParse(decodeHeader(request.headers.get("x-display-name")));
    const mimeResult = mimeTypeSchema.safeParse(
      request.headers.get("content-type") ?? "application/octet-stream",
    );
    if (!nameResult.success || !mimeResult.success) throw AppError.badRequest("Invalid file name or type");
    const displayName = nameResult.data;
    if (
      link.allowedExtensions.length > 0 &&
      !link.allowedExtensions.includes(extensionOf(displayName))
    ) {
      throw AppError.badRequest(`Allowed file types: ${link.allowedExtensions.join(", ")}`);
    }
    const uploader = (decodeHeader(request.headers.get("x-uploader-name")) ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 80);

    const body = request.body;
    if (!body) throw AppError.badRequest("Request body is empty");

    const owner = { id: link.createdBy.id, role: link.createdBy.role as Role };
    const folderPath = link.folder.path;
    await assertCanUpload(owner, folderPath).catch(() => {
      throw AppError.badRequest("This upload link is no longer accepting files");
    });
    await assertWithinQuota(owner.id, BigInt(size)).catch(() => {
      throw AppError.badRequest("The owner of this link is out of storage space");
    });

    // Reserve one upload slot atomically so concurrent uploads respect the cap.
    const reserved = await db.shareLink.updateMany({
      where: {
        id: link.id,
        revokedAt: null,
        ...(link.maxUploads !== null ? { uploadCount: { lt: link.maxUploads } } : {}),
      },
      data: { uploadCount: { increment: 1 }, lastAccessAt: new Date() },
    });
    if (reserved.count !== 1) throw AppError.badRequest("This upload link has reached its limit");
    reservedLinkId = link.id;

    const { key, id } = buildObjectKey();
    const nodeStream = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
    // Client cancel / refresh: fail the stream so the partial upload is dropped.
    const onAbort = () => nodeStream.destroy(new Error("Upload aborted by client"));
    if (request.signal.aborted) onAbort();
    else request.signal.addEventListener("abort", onAbort, { once: true });
    const hashing = hashStream(nodeStream);
    let mimeType = mimeResult.data;

    await putObjectCompensated(key, hashing.stream, size, { "Content-Type": mimeType }, async () => {
      if (hashing.bytes() !== size) {
        throw AppError.badRequest("Upload was incomplete. Please try again.");
      }
      // Anonymous content: an image/PDF extension must match the bytes too,
      // not just the client's Content-Type.
      mimeType = resolveUploadMime(mimeForExtension(displayName) ?? mimeResult.data, hashing.head());
      await db.file.create({
        data: {
          id,
          ownerId: owner.id,
          displayName,
          objectKey: key,
          mimeType,
          size: BigInt(size),
          sha256: hashing.digest(),
          scanStatus: initialScanStatus(),
          folderPath,
          visibility: "PRIVATE",
        },
      });
    });
    reservedLinkId = null;

    // Stored and recorded; follow-ups must not fail the upload.
    const { updateSearchVector, invalidateUserSearchCache } = await import("@/lib/search");
    const { queueThumbnail } = await import("@/lib/thumbnails");
    const detail = uploader ? `${displayName} (from ${uploader})` : displayName;
    const followUps = await Promise.allSettled([
      bustStorageUsage([owner.id]),
      updateSearchVector(id).then(() => invalidateUserSearchCache(owner.id)),
      queueScan(key),
      /** With scanning on, the scan verdict queues the thumbnail instead. */
      clamavEnabled ? Promise.resolve() : queueThumbnail({ id, mimeType, size: BigInt(size), displayName }),
      recordShareAccess(link, "UPLOAD", { detail }),
      recordAudit({
        actorId: null,
        ip: auditIpFrom(request.headers),
        action: "share_link.upload",
        targetType: "file",
        targetId: id,
        metadata: { linkId: link.id, displayName, size: size.toString(), folderPath, uploader },
      }),
    ]);
    for (const r of followUps) {
      if (r.status === "rejected") console.error(`[share-upload] Follow-up for ${id} failed:`, r.reason);
    }

    return Response.json(
      { ok: true, name: displayName, scanStatus: initialScanStatus() },
      { status: 201 },
    );
  } catch (err) {
    if (reservedLinkId) {
      await db.shareLink
        .update({ where: { id: reservedLinkId }, data: { uploadCount: { decrement: 1 } } })
        .catch(() => {});
    }
    if (statusFor(err) >= 500) console.error("[share-upload] Unexpected error:", err);
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
