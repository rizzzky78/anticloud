import { type NextRequest } from "next/server";
import { db } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import { recordAudit } from "@/lib/audit";
import { zipObjects } from "@/lib/zip-stream";
import { toApiError, statusFor } from "@/lib/result";
import { scanBlock } from "@/lib/scan";
import {
  clientIp,
  consumeShareDownload,
  getShareAccess,
  recordShareAccess,
} from "@/lib/share-links";
import {
  MAX_ZIP_FILES,
  folderLinkFileWhere,
  relativeDir,
  resolveLinkDir,
} from "@/lib/share-folders";

export const runtime = "nodejs";

/**
 * GET /api/s/[token]/zip?dir=<relative path>
 *
 * Stream a FOLDER share link's folder (or a subfolder) as one ZIP, keeping
 * the directory layout. Counts as one download against `maxDownloads`,
 * refused on view-only links, and rate-limited per client.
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
    if (link.kind !== "FOLDER" || !link.folder) return new Response(null, { status: 404 });
    if (!link.allowDownload) return new Response(null, { status: 403 });

    const root = link.folder.path;
    const abs = resolveLinkDir(root, request.nextUrl.searchParams.get("dir"));
    if (!abs) return new Response(null, { status: 404 });

    const limit = await checkRateLimit(`share-zip:${link.id}:${await clientIp()}`, 5, 600);
    if (!limit.allowed) {
      return new Response(null, { status: 429, headers: { "Retry-After": String(limit.resetIn) } });
    }

    const files = await db.file.findMany({
      where: folderLinkFileWhere(abs, true),
      orderBy: [{ folderPath: "asc" }, { displayName: "asc" }],
      take: MAX_ZIP_FILES + 1,
      select: {
        id: true,
        displayName: true,
        objectKey: true,
        folderPath: true,
        scanStatus: true,
        contentUploadedById: true,
        ownerId: true,
      },
    });
    if (files.length === 0) return new Response(null, { status: 404 });
    if (files.length > MAX_ZIP_FILES) {
      return Response.json(
        { code: "BAD_REQUEST", message: `Folders over ${MAX_ZIP_FILES} files cannot be zipped; open a subfolder instead.` },
        { status: 400 },
      );
    }

    /** Antivirus gate: blocked entries are left out of the archive (anonymous viewer). */
    const servable = files.filter(
      (f) => !scanBlock({ scanStatus: f.scanStatus, uploaderId: f.contentUploadedById ?? f.ownerId }, null),
    );
    if (servable.length === 0) return new Response(null, { status: 404 });

    if (!(await consumeShareDownload(link))) return new Response(null, { status: 410 });
    const name = abs === root ? link.folder.name : abs.slice(abs.lastIndexOf("/") + 1);
    await recordShareAccess(link, "DOWNLOAD", { detail: `${name}.zip (${servable.length} files)` });
    await recordAudit({
      actorId: null,
      action: "share_link.download_zip",
      targetType: "folder",
      targetId: abs,
      metadata: { linkId: link.id, files: servable.length },
    });

    const body = zipObjects(async (zip) => {
      for (const file of servable) {
        await zip.addObject(file.displayName, file.objectKey, relativeDir(abs, file.folderPath));
      }
    });

    const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    return new Response(body, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${ascii}.zip"; filename*=UTF-8''${encodeURIComponent(name)}.zip`,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex",
      },
    });
  } catch (err) {
    return Response.json(toApiError(err), { status: statusFor(err) });
  }
}
