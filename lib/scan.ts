import type { ScanStatus } from "@prisma/client";
import { clamavEnabled, env } from "@/lib/env";
import { enqueueJob } from "@/lib/jobs";
import { redis, redisKey, NS } from "@/lib/redis";
import { AppError } from "@/lib/result";

/**
 * Antivirus scanning contract (plan/phase-25).
 *
 * Content is scanned by the worker after it lands in storage. A verdict is
 * keyed by `objectKey`, so it follows the binary between `File` and
 * `FileVersion` rows. This module holds the pieces every caller shares: the
 * initial status for new content, queueing, and the serving gate.
 */

/** Scan status for a row that just received new content. */
export function initialScanStatus(): ScanStatus | null {
  return clamavEnabled ? "PENDING" : null;
}

/**
 * Queue a background scan of one stored binary. No-op while scanning is off.
 * Eight attempts on the default backoff cover roughly 30 minutes, enough for a
 * clamd container that is still downloading its signature database.
 */
export async function queueScan(objectKey: string): Promise<void> {
  if (!clamavEnabled) return;
  await enqueueJob({ type: "VIRUS_SCAN", payload: { objectKey }, maxAttempts: 8 });
}

/**
 * Where a PENDING scan stands, for live status in the UI. clamd reports no
 * progress, so this is the job's state: waiting in the scan lane, being
 * scanned now, or waiting to retry after a failed attempt.
 */
export type ScanPhase = "queued" | "scanning" | "retrying";

/** Short-lived Redis marker set by the worker; absent means "queued". */
function scanPhaseKey(objectKey: string): string {
  return redisKey(NS.job, "scan", "phase", objectKey);
}

/**
 * Record (or with null, clear) the phase of a scan. Best-effort: the marker
 * only drives status text, so a Redis error never fails the scan. The TTL
 * outlives a scan (CLAMAV_SCAN_TIMEOUT_MS) or a retry backoff (15 min max).
 */
export async function setScanPhase(objectKey: string, phase: ScanPhase | null): Promise<void> {
  const key = scanPhaseKey(objectKey);
  await (phase ? redis.set(key, phase, "EX", 30 * 60) : redis.del(key)).catch((err) =>
    console.error("[scan] Failed to record scan phase:", err),
  );
}

/** Current phase of a PENDING scan; "queued" when nothing is recorded. */
export async function getScanPhase(objectKey: string): Promise<ScanPhase> {
  const value = await redis.get(scanPhaseKey(objectKey)).catch(() => null);
  return value === "scanning" || value === "retrying" ? value : "queued";
}

/** The scan facts the gate needs about one binary. */
export interface ScannedContent {
  scanStatus: ScanStatus | null;
  /** Who uploaded this binary (File.contentUploadedById ?? ownerId, or FileVersion.uploadedById). */
  uploaderId: string | null;
}

export type ScanBlock = "INFECTED" | "SCAN_PENDING" | null;

/**
 * Whether a viewer may receive the bytes of this content.
 *
 * - INFECTED is blocked for everyone, also when scanning was switched off later.
 * - PENDING / FAILED are blocked in strict mode for everyone but the uploader,
 *   and only while scanning is on (a removed scanner must not strand content).
 * - CLEAN, SKIPPED and null (never scanned) are served.
 */
export function scanBlock(content: ScannedContent, viewerId?: string | null): ScanBlock {
  if (content.scanStatus === "INFECTED") return "INFECTED";
  const awaiting = content.scanStatus === "PENDING" || content.scanStatus === "FAILED";
  if (awaiting && clamavEnabled && env.CLAMAV_STRICT) {
    const isUploader = !!viewerId && viewerId === content.uploaderId;
    if (!isUploader) return "SCAN_PENDING";
  }
  return null;
}

/** Throw the matching 423 AppError when the content may not be served. */
export function assertServable(content: ScannedContent, viewerId?: string | null): void {
  const block = scanBlock(content, viewerId);
  if (block === "INFECTED") throw AppError.infected();
  if (block === "SCAN_PENDING") throw AppError.scanPending();
}
