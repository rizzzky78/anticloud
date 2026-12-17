import type { ScanStatus } from "@prisma/client";
import { recordAudit } from "@/lib/audit";
import { clamdVersion, scanStream } from "@/lib/clamav";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { bustFileMeta } from "@/lib/file-meta";
import { queueDriveSyncFiles } from "@/lib/google-drive";
import { notify } from "@/lib/notify";
import { invalidateUserSearchCache } from "@/lib/search";
import { getObjectStream, statObject } from "@/lib/storage";
import { queueThumbnail } from "@/lib/thumbnails";
import { setScanPhase } from "@/lib/scan";

/**
 * VIRUS_SCAN job handler (plan/phase-25 step 25.4).
 *
 * The verdict is keyed by `objectKey`, not by row id: it lands on whichever
 * row holds the binary when the scan finishes (`File`, else `FileVersion`),
 * so a replace, restore or promote that races the scan never loses it.
 */

/** How long the clamd engine/database version is reused before asking again. */
const ENGINE_TTL_MS = 60 * 60_000;

let engineCache: { value: string; at: number } | null = null;

/** clamd version for `scanEngine`, cached for an hour; a stale value beats none. */
async function engineVersion(): Promise<string | null> {
  if (engineCache && Date.now() - engineCache.at < ENGINE_TTL_MS) return engineCache.value;
  try {
    const value = await clamdVersion();
    engineCache = { value, at: Date.now() };
    return value;
  } catch (err) {
    console.error("[scan] Failed to read clamd version:", err);
    return engineCache?.value ?? null;
  }
}

/** True when storage reports the object as missing (any other error propagates). */
function isMissingObject(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "NotFound" || code === "NoSuchKey";
}

/** Whether the binary still exists in storage. */
async function objectExists(objectKey: string): Promise<boolean> {
  try {
    await statObject(objectKey);
    return true;
  } catch (err) {
    if (isMissingObject(err)) return false;
    throw err;
  }
}

/** Size of the content, from the row that currently holds `objectKey`. */
async function holderSize(objectKey: string): Promise<bigint | null> {
  const file = await db.file.findUnique({ where: { objectKey }, select: { size: true } });
  if (file) return file.size;
  const version = await db.fileVersion.findUnique({ where: { objectKey }, select: { size: true } });
  return version?.size ?? null;
}

interface Verdict {
  scanStatus: ScanStatus;
  scanSignature: string | null;
  scanEngine: string | null;
}

/** Write scan fields on the holder of `objectKey`: `File` first, else `FileVersion`. */
async function writeScanFields(
  objectKey: string,
  data: Verdict & { scannedAt: Date },
): Promise<"file" | "version" | null> {
  const file = await db.file.updateMany({ where: { objectKey }, data });
  if (file.count > 0) return "file";
  const version = await db.fileVersion.updateMany({ where: { objectKey }, data });
  return version.count > 0 ? "version" : null;
}

/**
 * Record that the last attempt failed. Only a pending or never-scanned row
 * moves to FAILED, so a duplicate job can never downgrade an existing verdict
 * (an INFECTED row must stay blocked).
 */
async function markFailed(objectKey: string): Promise<void> {
  const where = { objectKey, OR: [{ scanStatus: "PENDING" as const }, { scanStatus: null }] };
  const data = { scanStatus: "FAILED" as const, scannedAt: new Date() };
  const file = await db.file.updateMany({ where, data });
  if (file.count === 0) {
    await db.fileVersion.updateMany({ where, data });
    return;
  }
  /** Search results cache the scan badge for minutes; drop them. */
  await invalidateUserSearchCache().catch(() => {});
}

/** Run follow-ups independently; a failed one is logged, never fails the job. */
async function settle(label: string, tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  for (const r of results) {
    if (r.status === "rejected") console.error(`[scan] ${label} follow-up failed:`, r.reason);
  }
}

/**
 * Side effects of a verdict on a live `File`: refresh cached metadata, alert
 * on INFECTED, and release the downstream jobs that waited for a scan
 * (thumbnail, Drive push) on CLEAN or SKIPPED.
 */
async function afterFileVerdict(objectKey: string, verdict: Verdict): Promise<void> {
  const file = await db.file.findUnique({
    where: { objectKey },
    select: {
      id: true,
      displayName: true,
      mimeType: true,
      size: true,
      ownerId: true,
      contentUploadedById: true,
    },
  });
  if (!file) return;

  await bustFileMeta(file.id).catch((err) => console.error("[scan] Failed to bust file meta:", err));
  /** Search results cache the scan badge for minutes; drop them. */
  await invalidateUserSearchCache().catch((err) => console.error("[scan] Failed to bust search cache:", err));

  if (verdict.scanStatus === "INFECTED") {
    const admins = await db.user.findMany({
      where: { role: "SUPERADMIN", disabledAt: null },
      select: { id: true },
    });
    const recipients = new Set<string>(admins.map((a) => a.id));
    if (file.contentUploadedById) recipients.add(file.contentUploadedById);
    if (file.ownerId) recipients.add(file.ownerId);
    const signature = verdict.scanSignature ?? "unknown signature";

    await settle("infected", [
      notify(recipients, {
        type: "SECURITY",
        fileId: file.id,
        message: `"${file.displayName}" was flagged by the antivirus scanner (${signature}) and blocked.`,
      }),
      recordAudit({
        actorId: null,
        action: "file.scan.infected",
        targetType: "file",
        targetId: file.id,
        metadata: { signature: verdict.scanSignature, objectKey, scanEngine: verdict.scanEngine },
      }),
    ]);
    return;
  }

  if (verdict.scanStatus === "CLEAN" || verdict.scanStatus === "SKIPPED") {
    await settle("release", [
      queueThumbnail({ id: file.id, mimeType: file.mimeType, size: file.size, displayName: file.displayName }),
      queueDriveSyncFiles(file.id),
    ]);
  }
}

export type ScanObjectResult =
  | { skipped: "deleted" }
  | { objectKey: string; scanStatus: ScanStatus; signature: string | null; target: "file" | "version" | null };

/**
 * Scan one stored binary and record the verdict on its current holder.
 *
 * - No holder row but the object exists: a promote-derivative swap is in
 *   flight, so throw and let the job retry.
 * - No holder and no object: the content was deleted; nothing to do.
 * - Larger than `CLAMAV_MAX_SCAN_MB`: SKIPPED without contacting clamd.
 * - Any error on the last attempt marks the content FAILED, then rethrows so
 *   the job dead-letters as usual.
 */
export async function scanObject(
  objectKey: string,
  { lastAttempt }: { lastAttempt: boolean },
): Promise<ScanObjectResult> {
  await setScanPhase(objectKey, "scanning");
  try {
    const size = await holderSize(objectKey);
    if (size === null) {
      if (await objectExists(objectKey)) {
        throw new Error("Scan target has no holder row yet (content swap in progress)");
      }
      await setScanPhase(objectKey, null);
      return { skipped: "deleted" };
    }

    let verdict: Verdict;
    if (size > BigInt(env.CLAMAV_MAX_SCAN_MB) * BigInt(1024 * 1024)) {
      verdict = { scanStatus: "SKIPPED", scanSignature: null, scanEngine: null };
    } else {
      const result = await scanStream(await getObjectStream(objectKey));
      const scanEngine = await engineVersion();
      verdict =
        result.result === "clean"
          ? { scanStatus: "CLEAN", scanSignature: null, scanEngine }
          : result.result === "infected"
            ? { scanStatus: "INFECTED", scanSignature: result.signature, scanEngine }
            : { scanStatus: "SKIPPED", scanSignature: null, scanEngine };
    }

    const target = await writeScanFields(objectKey, { ...verdict, scannedAt: new Date() });
    await setScanPhase(objectKey, null);
    if (target === "file") await afterFileVerdict(objectKey, verdict);
    return { objectKey, scanStatus: verdict.scanStatus, signature: verdict.scanSignature, target };
  } catch (err) {
    if (lastAttempt) {
      await markFailed(objectKey).catch((e) => console.error("[scan] Failed to mark scan FAILED:", e));
    }
    await setScanPhase(objectKey, lastAttempt ? null : "retrying");
    throw err;
  }
}
