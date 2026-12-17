import { Readable } from "node:stream";
import { type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getObjectStream } from "@/lib/storage";
import { toApiError, statusFor } from "@/lib/result";
import { safeContentHeaders } from "@/lib/content-headers";
import { isFileLocked } from "@/lib/file-password";
import { isIsolatedPath } from "@/lib/folders";
import { assertServable } from "@/lib/scan";

export const runtime = "nodejs";

/**
 * GET /api/files/p/[token]
 *
 * Token-validated permanent URL. No authentication required — the token IS the
 * credential. However, the token is NOT a pure capability: the file's current
 * permission state is validated on every request.
 *
 * Returns 404 when any of the following are true:
 *   • Token does not match any file's `permanentUrlToken`.
 *   • File is soft-deleted.
 *   • File has expired (`expiresAt` is in the past).
 *   • File visibility is PRIVATE (changing visibility invalidates the URL).
 *   • File is mention-restricted (only mentioned users may access it).
 *   • File has an access password this browser has not unlocked.
 *   • File lies inside an isolated folder.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const { token } = await params;
    // Tokens are 36-char UUIDs (legacy) or 32-char base64url; reject junk early.
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return new Response(null, { status: 404 });

    const file = await db.file.findFirst({
      where: {
        permanentUrlToken: token,
        deletedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
    });

    if (!file) return new Response(null, { status: 404 });

    // Permanent URLs are public-only. Revoking public access makes the URL stop
    // serving even if the token itself has not changed.
    if (file.visibility !== "PUBLIC" || file.isMentionRestricted) {
      return new Response(null, { status: 404 });
    }
    // Password-protected files serve only to browsers that unlocked them
    // (on /public/<id>); the URL alone is not enough.
    // Files inside an isolated folder are never served anonymously.
    if (await isIsolatedPath(file.folderPath)) {
      return new Response(null, { status: 404 });
    }
    if (await isFileLocked(file, "GUEST")) {
      return new Response(null, { status: 404 });
    }
    /** Antivirus gate: anonymous callers only ever get clean or unscanned content. */
    assertServable({
      scanStatus: file.scanStatus,
      uploaderId: file.contentUploadedById ?? file.ownerId,
    }, null);

    const { recordAudit } = await import("@/lib/audit");
    await recordAudit({
      actorId: null,
      action: "file.permanent_url_serve",
      targetType: "file",
      targetId: file.id,
      metadata: { displayName: file.displayName },
    });

    const minioStream = await getObjectStream(file.objectKey);
    const webStream = Readable.toWeb(minioStream) as ReadableStream;

    return new Response(webStream, {
      status: 200,
      headers: {
        ...safeContentHeaders(file.mimeType, file.displayName, {
          forceDownload: request.nextUrl.searchParams.get("download") === "1",
        }),
        "Content-Length": file.size.toString(),
        // Safe to cache briefly — CDN/proxy revalidation is fine for public content.
        "Cache-Control": file.accessPasswordHash
          ? "private, no-cache"
          : "public, max-age=300, stale-while-revalidate=60",
      },
    });
  } catch (err) {
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
