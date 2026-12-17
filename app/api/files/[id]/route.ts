import { Readable } from "node:stream";
import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth-context";
import { db } from "@/lib/db";
import { getObjectStream, getPartialObjectStream } from "@/lib/storage";
import { toApiError, statusFor } from "@/lib/result";
import { getCachedAccess } from "@/lib/permissions";
import { safeContentHeaders } from "@/lib/content-headers";
import { isFileLocked } from "@/lib/file-password";
import { assertServable, scanBlock, type ScannedContent } from "@/lib/scan";
import type { Role } from "@prisma/client";

export const runtime = "nodejs";

/** Without a thumbnail, previews fall back to the original only below this size. */
const PREVIEW_ORIGINAL_MAX_BYTES = 3 * 1024 * 1024;

/**
 * Load a live (not soft-deleted, not expired) file and resolve read access via
 * the central permission resolver, so downloads honor exactly the same rules
 * as the detail page, listings and search (incl. mention restriction).
 */
async function resolveReadAccess(
  user: { id: string; role: Role } | null,
  fileId: string,
) {
  const file = await db.file.findFirst({
    where: {
      id: fileId,
      deletedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
  });
  if (!file) return { file: null, allowed: false };

  const level = await getCachedAccess(user, fileId);
  // A password-protected file serves nothing (not even its thumbnail) until
  // this browser has unlocked it.
  const allowed = level !== null && !(await isFileLocked(file, level));
  return { file, allowed };
}

/**
 * Parse a single-range HTTP `Range` header against a known object size.
 * Supports `bytes=start-end`, `bytes=start-`, and `bytes=-suffixLength`.
 * Returns clamped, inclusive byte bounds, or `null` when there is no usable
 * range (absent header, malformed, multi-range, or unsatisfiable).
 */
function parseRangeHeader(
  header: string | null,
  size: number,
): { start: number; end: number } | null {
  if (!header || size <= 0) return null;

  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;

  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;

  let start: number;
  let end: number;

  if (rawStart === "") {
    // Suffix range: last N bytes.
    const suffix = Number(rawEnd);
    if (suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? size - 1 : Number(rawEnd);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start > end || start >= size) return null;

  return { start, end: Math.min(end, size - 1) };
}

/**
 * GET /api/files/[id]
 *
 * Streams the file binary from MinIO. Returns 404 for both non-existent files
 * and permission failures to prevent existence enumeration. Honors HTTP `Range`
 * requests (206) so audio/video players can seek.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    // getCurrentUser is safe to call in unauthenticated contexts; it returns
    // null rather than throwing when no session is present.
    const session = await getCurrentUser().catch(() => null);

    const user = session
      ? { id: session.user.id, role: session.user.role as Role }
      : null;
    const { file, allowed } = await resolveReadAccess(user, id);

    if (!file || !allowed) {
      return new Response(null, { status: 404 });
    }

    const totalSize = Number(file.size);
    const range = parseRangeHeader(request.headers.get("range"), totalSize);

    // Thumbnail/preview requests from file lists. These fire once per visible
    // row, so they must not be audited (would flood the trail) and should be
    // browser-cacheable rather than revalidated on every scroll/back-nav.
    const isPreview = request.nextUrl.searchParams.get("preview") === "1";

    /**
     * Antivirus gate, applied only after access is confirmed so a 423 never
     * reveals a file to callers without access. Previews answer 404 instead,
     * letting the list fall back to the type icon.
     */
    const content: ScannedContent = {
      scanStatus: file.scanStatus,
      uploaderId: file.contentUploadedById ?? file.ownerId,
    };
    if (isPreview && scanBlock(content, user?.id)) {
      return new Response(null, { status: 404 });
    }
    assertServable(content, user?.id);

    // List previews: serve the generated thumbnail of any type when there is
    // one, and never stream a large original just to draw a 36px chip.
    if (isPreview && file.thumbnailKey) {
      const thumb = await getObjectStream(file.thumbnailKey).catch(() => null);
      if (thumb) {
        return new Response(Readable.toWeb(thumb) as ReadableStream, {
          status: 200,
          headers: {
            "Content-Type": "image/webp",
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
            "Cache-Control": "private, max-age=300, stale-while-revalidate=600",
          },
        });
      }
    }
    if (isPreview && file.mimeType.startsWith("image/")) {
      if (totalSize > PREVIEW_ORIGINAL_MAX_BYTES) return new Response(null, { status: 404 });
    }

    // Record one audit entry per view. Media players issue many follow-up Range
    // requests while seeking; only the initial request (full body, or a range
    // starting at byte 0) is logged so the audit trail isn't flooded.
    if (!isPreview && (!range || range.start === 0)) {
      const { recordAudit } = await import("@/lib/audit");
      await recordAudit({
        actorId: session?.user?.id || null,
        action: "file.download",
        targetType: "file",
        targetId: file.id,
        metadata: { displayName: file.displayName },
      });
    }

    const forceDownload = request.nextUrl.searchParams.get("download") === "1";

    const commonHeaders: Record<string, string> = {
      ...safeContentHeaders(file.mimeType, file.displayName, { forceDownload }),
      "Cache-Control": isPreview
        ? "private, max-age=300, stale-while-revalidate=600"
        : "private, no-cache",
      // Advertise range support so players (Safari especially) enable seeking.
      "Accept-Ranges": "bytes",
    };

    // Partial content — stream just the requested byte window for media seeking.
    if (range) {
      const chunkLength = range.end - range.start + 1;
      const partial = await getPartialObjectStream(
        file.objectKey,
        range.start,
        chunkLength,
      );
      const partialStream = Readable.toWeb(partial) as ReadableStream;
      return new Response(partialStream, {
        status: 206,
        headers: {
          ...commonHeaders,
          "Content-Length": chunkLength.toString(),
          "Content-Range": `bytes ${range.start}-${range.end}/${totalSize}`,
        },
      });
    }

    const minioStream = await getObjectStream(file.objectKey);
    const webStream = Readable.toWeb(minioStream) as ReadableStream;

    return new Response(webStream, {
      status: 200,
      headers: {
        ...commonHeaders,
        "Content-Length": totalSize.toString(),
      },
    });
  } catch (err) {
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
