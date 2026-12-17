import { NextResponse } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, errorResponse } from "@/lib/result";
import { db } from "@/lib/db";
import { filterAccessibleFileIds, getCachedAccess } from "@/lib/permissions";
import { isFileLocked } from "@/lib/file-password";
import type { Role } from "@prisma/client";
import { enqueueJob } from "@/lib/jobs";
import { zipObjects } from "@/lib/zip-stream";
import { scanBlock } from "@/lib/scan";

// Hard-depends on the Node runtime: node:stream (Readable.toWeb), archiver, and
// MinIO object streams are unavailable on the Edge runtime.
export const runtime = "nodejs";

const bulkDownloadSchema = z.object({
  fileIds: z.array(z.string().min(1)).max(1000),
});

// Max files for sync stream; above this we trigger an async job
const MAX_SYNC_FILES = 50;

export async function POST(req: Request) {
  try {
    const session = await getCurrentUser();
    if (!session) throw AppError.unauthorized();

    const body = await req.json().catch(() => {
      throw AppError.badRequest("Request body must be JSON");
    });
    // Duplicate ids would add the same file twice to the archive.
    const requested = [...new Set(bulkDownloadSchema.parse(body).fileIds)];

    // Leave out password-protected files this browser has not unlocked. Done
    // here because the async worker has no browser cookies to check.
    const caller = { id: session.user.id, role: session.user.role as Role };
    const protectedFiles = await db.file.findMany({
      where: { id: { in: requested }, accessPasswordHash: { not: null } },
      select: { id: true, accessPasswordHash: true },
    });
    const lockedIds = new Set<string>();
    await Promise.all(
      protectedFiles.map(async (f) => {
        const level = await getCachedAccess(caller, f.id).catch(() => null);
        if (level && (await isFileLocked(f, level))) lockedIds.add(f.id);
      }),
    );
    const fileIds = requested.filter((id) => !lockedIds.has(id));

    if (fileIds.length === 0) {
      throw AppError.badRequest(
        requested.length ? "Selected files are password protected" : "No files selected",
      );
    }

    const { recordAudit } = await import("@/lib/audit");
    await recordAudit({
      actorId: session.user.id,
      action: "file.bulk_download",
      targetType: "bulk",
      targetId: null,
      metadata: { fileIdsCount: fileIds.length, async: fileIds.length > MAX_SYNC_FILES },
    });

    if (fileIds.length > MAX_SYNC_FILES) {
      // Phase 09 §9.4: Async bulk download
      const job = await enqueueJob({
        type: "BULK_ARCHIVE",
        payload: { fileIds, userId: session.user.id },
      });
      return NextResponse.json({
        async: true,
        jobId: job.id,
        message: "Archive job queued. Please poll status.",
      });
    }

    // Phase 09 §9.3: Sync stream bulk download
    // 1. Resolve requested files, and which of them the caller may read
    //    (central predicate: excludes soft-deleted, expired, and
    //    mention-restricted files the caller is not mentioned on).
    const user = { id: session.user.id, role: session.user.role as string };
    const [files, permittedIds] = await Promise.all([
      db.file.findMany({
        where: { id: { in: fileIds } },
        select: {
          id: true,
          displayName: true,
          objectKey: true,
          scanStatus: true,
          contentUploadedById: true,
          ownerId: true,
        },
      }),
      filterAccessibleFileIds(user, fileIds),
    ]);

    // Stream the ZIP straight back to the client (shared with folder links).
    const webStream = zipObjects(async (zip) => {
      let manifest = "Bulk Download Manifest\n\n";
      for (const reqFileId of fileIds) {
        const file = files.find((f: { id: string }) => f.id === reqFileId);

        if (!file) {
          manifest += `[EXCLUDED] ID ${reqFileId}: File not found\n`;
          continue;
        }

        if (!permittedIds.has(file.id)) {
          manifest += `[EXCLUDED] ${file.displayName}: Access denied\n`;
          continue;
        }

        const block = scanBlock(
          { scanStatus: file.scanStatus, uploaderId: file.contentUploadedById ?? file.ownerId },
          session.user.id,
        );
        if (block) {
          manifest += `[EXCLUDED] ${file.displayName}: ${block === "INFECTED" ? "Blocked by antivirus" : "Awaiting virus scan"}\n`;
          continue;
        }

        manifest += (await zip.addObject(file.displayName, file.objectKey))
          ? `[INCLUDED] ${file.displayName}\n`
          : `[EXCLUDED] ${file.displayName}: Storage error\n`;
      }
      zip.addText("manifest.txt", manifest);
    });

    // Return the response as a downloadable attachment.
    return new NextResponse(webStream, {
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": 'attachment; filename="archive.zip"',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
