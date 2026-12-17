import type { Prisma, ScanStatus } from '@prisma/client';
import { db } from '@/lib/db';
import { clamavEnabled } from '@/lib/env';
import { redis } from '@/lib/redis';
import { queueScan } from '@/lib/scan';

/**
 * Queue VIRUS_SCAN jobs for stored content that was never scanned
 * (plan/phase-25, step 25.8). Rows move to PENDING as they are queued, so a
 * second run only picks up what is still unscanned. Safe to stop and re-run.
 *
 *   bun run backfill:scans            never scanned (scanStatus = null)
 *   bun run backfill:scans --all      also CLEAN and SKIPPED (apply new signatures)
 *   bun run backfill:scans --failed   also FAILED (after a clamd outage)
 *
 * Flags combine. Run it off-hours: scans share the single worker job loop.
 */

const BATCH_SIZE = 500;
const KNOWN_FLAGS = new Set(['--all', '--failed']);

/** Which scan statuses this run picks up; `null` (never scanned) is always included. */
function statusFilter(args: string[]): Prisma.FileWhereInput & Prisma.FileVersionWhereInput {
  const statuses: ScanStatus[] = [];
  if (args.includes('--all')) statuses.push('CLEAN', 'SKIPPED');
  if (args.includes('--failed')) statuses.push('FAILED');
  if (statuses.length === 0) return { scanStatus: null };
  return { OR: [{ scanStatus: null }, { scanStatus: { in: statuses } }] };
}

async function main() {
  if (!clamavEnabled) {
    console.error(
      'Antivirus scanning is off: set CLAMAV_HOST (and start the clamav service) before running backfill:scans.',
    );
    process.exitCode = 1;
    return;
  }

  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => !KNOWN_FLAGS.has(arg));
  if (unknown.length > 0) {
    console.error(`Unknown option(s): ${unknown.join(' ')}. Use --all and/or --failed.`);
    process.exitCode = 1;
    return;
  }

  const filter = statusFilter(args);

  /**
   * Both tables are walked by id: rows leave the filter once marked PENDING,
   * and `id > lastId` keeps the walk moving even if a write races the run.
   */
  let files = 0;
  let lastId = '';
  for (;;) {
    const where: Prisma.FileWhereInput = { AND: [filter, { id: { gt: lastId } }] };
    const batch = await db.file.findMany({
      where,
      select: { id: true, objectKey: true },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    });
    if (batch.length === 0) break;
    await db.file.updateMany({
      where: { AND: [filter, { id: { in: batch.map((row) => row.id) } }] },
      data: { scanStatus: 'PENDING' },
    });
    for (const row of batch) await queueScan(row.objectKey);
    files += batch.length;
    lastId = batch[batch.length - 1].id;
    console.log(`  files: ${files} queued`);
  }

  let versions = 0;
  lastId = '';
  for (;;) {
    const where: Prisma.FileVersionWhereInput = { AND: [filter, { id: { gt: lastId } }] };
    const batch = await db.fileVersion.findMany({
      where,
      select: { id: true, objectKey: true },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    });
    if (batch.length === 0) break;
    await db.fileVersion.updateMany({
      where: { AND: [filter, { id: { in: batch.map((row) => row.id) } }] },
      data: { scanStatus: 'PENDING' },
    });
    for (const row of batch) await queueScan(row.objectKey);
    versions += batch.length;
    lastId = batch[batch.length - 1].id;
    console.log(`  versions: ${versions} queued`);
  }

  console.log(`Queued virus scans for ${files} file(s) and ${versions} version(s).`);
}

main()
  .catch((err) => {
    console.error('Scan backfill failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
    redis.disconnect();
  });
