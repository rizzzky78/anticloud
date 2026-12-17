import { Readable } from "node:stream";
import { type NextRequest } from "next/server";
import { getObjectStream } from "@/lib/storage";
import { safeContentHeaders } from "@/lib/content-headers";
import {
  consumeShareDownload,
  getShareAccess,
  previewKind,
  recordShareAccess,
} from "@/lib/share-links";
import { recordAudit } from "@/lib/audit";
import { findFolderLinkFile } from "@/lib/share-folders";
import { toApiError, statusFor } from "@/lib/result";
import { assertServable } from "@/lib/scan";

export const runtime = "nodejs";

/**
 * GET /api/s/[token]
 *
 * Serve the file behind a public FILE share link, or `?file=<id>` inside a
 * FOLDER share link. No session required — the
 * token is the credential, checked against revocation, expiry, caps, the
 * browser's grant (gated links), view-only, and the file's live state.
 *
 *   ?preview=1   inline preview for the landing page (not counted; only for
 *                types a browser can show)
 *   (default)    download — refused on view-only links, counted against
 *                `maxDownloads`
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    const { token } = await params;
    const access = await getShareAccess(token);
    if (!access.ok) {
      return new Response(null, { status: access.reason === "not_found" ? 404 : 410 });
    }
    if (!access.granted) return new Response(null, { status: 401 });
    const { link } = access;
    // FILE links serve their file; FOLDER links serve `?file=<id>` from the subtree.
    const fileParam = request.nextUrl.searchParams.get("file");
    const file =
      link.kind === "FILE"
        ? link.file
        : link.kind === "FOLDER" && link.folder && fileParam && fileParam.length <= 64
          ? await findFolderLinkFile(link.folder.path, fileParam)
          : null;
    if (!file) return new Response(null, { status: 404 });
    /**
     * Antivirus gate after the link resolved the file, and before a download is
     * counted, so a blocked attempt never uses up `maxDownloads`.
     */
    assertServable({
      scanStatus: file.scanStatus,
      uploaderId: file.contentUploadedById ?? file.ownerId,
    }, null);

    const isPreview = request.nextUrl.searchParams.get("preview") === "1";
    if (isPreview) {
      if (!previewKind(file.mimeType)) return new Response(null, { status: 415 });
    } else {
      if (!link.allowDownload) return new Response(null, { status: 403 });
      if (!(await consumeShareDownload(link))) return new Response(null, { status: 410 });
      await recordShareAccess(link, "DOWNLOAD", {
        detail: link.kind === "FOLDER" ? file.displayName : null,
      });
      await recordAudit({
        actorId: null,
        action: "share_link.download",
        targetType: "file",
        targetId: file.id,
        metadata: { linkId: link.id },
      });
    }

    const stream = await getObjectStream(file.objectKey);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: {
        ...safeContentHeaders(file.mimeType, file.displayName, { forceDownload: !isPreview }),
        "Content-Length": file.size.toString(),
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex",
      },
    });
  } catch (err) {
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
