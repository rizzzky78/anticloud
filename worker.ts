import { PassThrough } from 'node:stream';
import { ZipArchive } from 'archiver';
import { consumeJobs, promoteDueJobs, recoverAbandonedJobs, requeueStrandedJobs } from './lib/jobs';
import { compressFile } from './lib/compression';
import { runMaintenance } from './lib/maintenance';
import { db } from './lib/db';
import { env } from './lib/env';
import { filterAccessibleFileIds } from './lib/permissions';
import { buildObjectKey, getObjectStream, KeyPrefix, putObject, removeObject } from './lib/storage';
import { createZipNamer } from './lib/zip-names';
import { notify } from './lib/notify';
import { Job } from '@prisma/client';

/** How often delayed (backoff) jobs are checked for promotion. */
const PROMOTE_INTERVAL_MS = 5_000;
/** How often jobs that lost their queue entry are re-queued. */
const REQUEUE_INTERVAL_MS = 5 * 60_000;
/** How often the maintenance pass (expiry, trash purge, archive cleanup) runs. */
const MAINTENANCE_INTERVAL_MS = 15 * 60_000;

function startSchedulers() {
  setInterval(() => {
    promoteDueJobs().catch((err) => console.error("[scheduler] promote failed:", err));
  }, PROMOTE_INTERVAL_MS);

  setInterval(() => {
    requeueStrandedJobs()
      .then((n) => n > 0 && console.log(`[scheduler] re-queued ${n} stranded job(s)`))
      .catch((err) => console.error("[scheduler] requeue failed:", err));
  }, REQUEUE_INTERVAL_MS);

  const maintain = () =>
    runMaintenance()
      .then((r) => {
        if (r.ran && (r.expired || r.purged || r.archivesRemoved || r.orphansRemoved)) {
          console.log(
            `[maintenance] expired=${r.expired} purged=${r.purged} archives=${r.archivesRemoved} orphans=${r.orphansRemoved}`,
          );
        }
      })
      .catch((err) => console.error("[maintenance] run failed:", err));
  setTimeout(maintain, 30_000);
  setInterval(maintain, MAINTENANCE_INTERVAL_MS);
}

/**
 * Stream a ZIP of the requested files (those the requester may still read)
 * straight into storage. Each attempt writes a fresh key; a failed attempt's
 * partial object is removed, so retries stay idempotent.
 */
async function buildBulkArchive(jobId: string, fileIds: string[], userId: string) {
  const { scanBlock } = await import('./lib/scan');
  const requester = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true } });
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
    requester ? filterAccessibleFileIds(requester, fileIds) : Promise.resolve(new Set<string>()),
  ]);
  const byId = new Map(files.map((f) => [f.id, f]));

  // archiver v8 ships named format classes; level 0 = store (stored blobs are
  // usually already compressed).
  const archive = new ZipArchive({ zlib: { level: 0 } });
  const body = new PassThrough();
  const { key } = buildObjectKey({ prefix: KeyPrefix.archive });

  const archiveFailed = new Promise<never>((_, reject) => {
    archive.on("error", reject);
    archive.on("warning", (err: NodeJS.ErrnoException) => {
      if (err?.code !== "ENOENT") reject(err);
    });
  });
  archive.pipe(body);
  const upload = putObject(key, body);

  try {
    const entryName = createZipNamer();
    let manifest = "Bulk Download Manifest\n\n";
    let included = 0;
    for (const id of fileIds) {
      const file = byId.get(id);
      if (!file) {
        manifest += `[EXCLUDED] ID ${id}: File not found\n`;
        continue;
      }
      if (!permittedIds.has(file.id)) {
        manifest += `[EXCLUDED] ${file.displayName}: Access denied\n`;
        continue;
      }
      const block = scanBlock(
        { scanStatus: file.scanStatus, uploaderId: file.contentUploadedById ?? file.ownerId },
        userId,
      );
      if (block) {
        manifest += `[EXCLUDED] ${file.displayName}: ${block === "INFECTED" ? "Blocked by antivirus" : "Awaiting virus scan"}\n`;
        continue;
      }
      try {
        archive.append(await getObjectStream(file.objectKey), { name: entryName(file.displayName) });
        manifest += `[INCLUDED] ${file.displayName}\n`;
        included++;
      } catch (err) {
        console.error(`[worker] Failed to read ${file.id} for archive:`, err);
        manifest += `[EXCLUDED] ${file.displayName}: Storage error\n`;
      }
    }
    archive.append(manifest, { name: "manifest.txt" });
    await Promise.race([Promise.all([archive.finalize(), upload]), archiveFailed]);

    await notify([userId], {
      type: "JOB",
      message: `Your ZIP archive of ${included} file(s) is ready to download from the jobs panel.`,
    }).catch(() => {});
  } catch (err) {
    archive.abort();
    body.destroy();
    await removeObject(key).catch(() => {});
    throw err;
  }

  // Served back through the app (auth-checked) rather than a presigned
  // storage URL: the storage endpoint is usually an internal host.
  return { success: true, archiveKey: key, downloadUrl: `/api/jobs/${jobId}/download` };
}

/**
 * Worker entry point.
 * Run this concurrently with the Next.js server.
 */
async function main() {
  console.log("Starting background worker...");

  const recovered = await recoverAbandonedJobs();
  if (recovered > 0) console.log(`Recovered ${recovered} abandoned job(s).`);
  startSchedulers();

  const handleJob = async (job: Job) => {
    console.log(`Processing job ${job.id} of type ${job.type}...`);

    switch (job.type) {
      case "COMPRESSION": {
        const { fileId } = job.payload as { fileId: string };
        return await compressFile(job.id, fileId);
      }
      
      case "BULK_ARCHIVE": {
        const { fileIds, userId } = job.payload as { fileIds: string[]; userId: string };
        return await buildBulkArchive(job.id, fileIds, userId);
      }

      case "THUMBNAIL": {
        const { fileId } = job.payload as { fileId: string };
        const { generateThumbnail } = await import("./lib/thumbnails");
        return await generateThumbnail(fileId, { lastAttempt: job.attempts + 1 >= job.maxAttempts });
      }

      case "DRIVE_SYNC": {
        const { runDriveJob } = await import("./lib/google-drive");
        return await runDriveJob(job.payload as import("./lib/google-drive").DriveJobPayload);
      }

      case "VIRUS_SCAN": {
        const { objectKey } = job.payload as { objectKey: string };
        const { scanObject } = await import("./lib/scan-job");
        return await scanObject(objectKey, { lastAttempt: job.attempts + 1 >= job.maxAttempts });
      }

      case "TTL_EXPIRY": {
        const report = await runMaintenance();
        return { success: true, ...report };
      }

      default:
        throw new Error(`Unknown job type: ${job.type}`);
    }
  };

  /**
   * Scans drain their own lane, capped below clamd's MaxThreads as the
   * ClamAV protocol docs advise for clients (bounded in-flight requests).
   */
  await Promise.all([
    consumeJobs(handleJob),
    consumeJobs(handleJob, { lane: "scan", concurrency: env.CLAMAV_SCAN_CONCURRENCY }),
  ]);
}

main().catch(err => {
  console.error("Fatal worker error:", err);
  process.exit(1);
});
