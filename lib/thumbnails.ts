import { db } from "@/lib/db";
import { clamavEnabled, officePreviewsEnabled } from "@/lib/env";
import { enqueueJob } from "@/lib/jobs";
import { buildObjectKey, KeyPrefix, putObject, removeObjects } from "@/lib/storage";
import { rendererFor } from "@/lib/thumbnail-renderers";

/**
 * Thumbnails (plan/phase-18, generalised in plan/phase-26).
 *
 * The worker renders a small WebP preview so file lists do not download
 * full-size originals for every visible row. `lib/thumbnail-renderers.ts`
 * turns each kind (image, SVG, PDF, office, video, audio, text) into a bitmap;
 * this module resizes it, stores it and attaches it. Unsupported types keep
 * their icon.
 */

const THUMB_SIZE = 320;

/**
 * Whether a preview is made for this content: a renderer exists, the size is
 * within that kind's cap, and office kinds need Gotenberg configured.
 */
export function supportsThumbnail(
  mimeType: string,
  size: bigint | number,
  displayName = "",
): boolean {
  const renderer = rendererFor(mimeType, displayName);
  if (!renderer) return false;
  if (renderer.kind === "office" && !officePreviewsEnabled) return false;
  return Number(size) <= renderer.maxBytes;
}

/** Queue thumbnail generation for a file when its type supports it. */
export async function queueThumbnail(file: {
  id: string;
  mimeType: string;
  size: bigint;
  displayName: string;
}) {
  if (!supportsThumbnail(file.mimeType, file.size, file.displayName)) return;
  await enqueueJob({ type: "THUMBNAIL", payload: { fileId: file.id }, maxAttempts: 2 });
}

/**
 * Record that the current content produced no preview, so backfill does not
 * queue it again, and drop any stale thumbnail. Guarded by `objectKey` like
 * the attach step: a content change since rendering wins.
 */
async function markFailed(file: { id: string; objectKey: string; thumbnailKey: string | null }) {
  const updated = await db.file.updateMany({
    where: { id: file.id, objectKey: file.objectKey },
    data: { thumbnailFailedAt: new Date(), thumbnailKey: null },
  });
  if (updated.count === 1 && file.thumbnailKey) {
    await removeObjects([file.thumbnailKey]).catch(() => {});
  }
}

/**
 * THUMBNAIL job handler: render the current content of a file to a WebP
 * thumbnail and swap it in. If the content changed while rendering, the new
 * thumbnail is discarded (a fresh job was queued by that change). A `null`
 * render, or an error on the last attempt, marks the content as failed.
 */
export async function generateThumbnail(
  fileId: string,
  opts: { lastAttempt?: boolean } = {},
): Promise<{ thumbnailKey: string | null }> {
  const file = await db.file.findUnique({
    where: { id: fileId },
    select: {
      id: true,
      objectKey: true,
      mimeType: true,
      size: true,
      displayName: true,
      thumbnailKey: true,
      deletedAt: true,
      scanStatus: true,
    },
  });
  if (!file || file.deletedAt) return { thumbnailKey: null };

  /**
   * Never feed flagged content to the renderers (plan/phase-25), and leave
   * content awaiting a verdict to the scan job, which queues this job again
   * once it is CLEAN or SKIPPED. Neither case marks the preview as failed.
   */
  const awaitingVerdict =
    clamavEnabled && (file.scanStatus === "PENDING" || file.scanStatus === "FAILED");
  if (file.scanStatus === "INFECTED" || awaitingVerdict) return { thumbnailKey: null };

  const renderer = rendererFor(file.mimeType, file.displayName);
  if (!renderer || !supportsThumbnail(file.mimeType, file.size, file.displayName)) {
    /** Content changed to a type without previews: drop a stale thumbnail. */
    if (file.thumbnailKey) {
      await db.file.update({ where: { id: file.id }, data: { thumbnailKey: null } });
      await removeObjects([file.thumbnailKey]).catch(() => {});
    }
    return { thumbnailKey: null };
  }

  let thumb: Buffer | null;
  try {
    const source = await renderer.render({ objectKey: file.objectKey, size: Number(file.size) });
    if (source) {
      const { default: sharp } = await import("sharp");
      let pipeline = sharp(source, { failOn: "error", limitInputPixels: 100_000_000, animated: false });
      if (renderer.kind === "image") pipeline = pipeline.rotate();
      thumb = await pipeline
        .resize(THUMB_SIZE, THUMB_SIZE, { fit: "inside", withoutEnlargement: true })
        .webp({ quality: 72 })
        .toBuffer();
    } else {
      thumb = null;
    }
  } catch (err) {
    if (opts.lastAttempt) await markFailed(file);
    throw err;
  }

  if (!thumb) {
    await markFailed(file);
    return { thumbnailKey: null };
  }

  const { key } = buildObjectKey({ prefix: KeyPrefix.thumbnail });
  await putObject(key, thumb, thumb.length, { "Content-Type": "image/webp" });

  /** Only attach if the file still has the content we rendered. */
  const updated = await db.file.updateMany({
    where: { id: file.id, objectKey: file.objectKey },
    data: { thumbnailKey: key, thumbnailFailedAt: null },
  });
  if (updated.count !== 1) {
    await removeObjects([key]).catch(() => {});
    return { thumbnailKey: null };
  }
  if (file.thumbnailKey) await removeObjects([file.thumbnailKey]).catch(() => {});
  return { thumbnailKey: key };
}
