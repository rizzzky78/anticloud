import { db } from '../lib/db';
import { queueThumbnail, supportsThumbnail } from '../lib/thumbnails';
import { redis } from '../lib/redis';

/**
 * Queue THUMBNAIL jobs for live files that have no preview yet (uploaded
 * before plan/phase-18 or phase-26). Files whose content already produced no
 * preview are skipped unless `--retry-failed` is given, e.g. after installing
 * ffmpeg / poppler or enabling Gotenberg. Safe to run repeatedly.
 */
async function main() {
  const retryFailed = process.argv.includes('--retry-failed');
  let cursor: string | undefined;
  let queued = 0;

  for (;;) {
    const batch = await db.file.findMany({
      where: { deletedAt: null, thumbnailKey: null, ...(retryFailed ? {} : { thumbnailFailedAt: null }) },
      select: { id: true, mimeType: true, size: true, displayName: true },
      orderBy: { id: 'asc' },
      take: 500,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (batch.length === 0) break;

    for (const file of batch) {
      if (!supportsThumbnail(file.mimeType, file.size, file.displayName)) continue;
      await queueThumbnail(file);
      queued++;
    }
    cursor = batch[batch.length - 1].id;
  }

  console.log(`Queued thumbnail generation for ${queued} file(s)${retryFailed ? ', failed previews included' : ''}.`);
}

main()
  .catch((err) => {
    console.error('Thumbnail backfill failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
    redis.disconnect();
  });
