"use client";

import { create } from "zustand";
import { toast } from "sonner";
import type { ScanStatus } from "@prisma/client";
import { getScanStatus } from "@/actions/scan-status";
import { unwrap } from "@/lib/result";
import type { ScanPhase } from "@/lib/api/types";

/**
 * Background upload engine. Lives at module scope (not in a component), so
 * uploads keep running after the upload dialog closes and across client-side
 * navigation. Files upload in parallel, up to `MAX_PARALLEL_UPLOADS` at once.
 *
 * Interruptions:
 * - Cancel aborts the request; the server then drops the partial object, and
 *   the File reference is released here.
 * - Reload / tab close: the browser warns first (`beforeunload`). If the user
 *   leaves anyway, the server drops the partial data, and the unfinished items
 *   are kept in localStorage (metadata only, never passwords) so the tray can
 *   offer to retry them once the user picks the same file again.
 */
export const MAX_PARALLEL_UPLOADS = 3;
const STORAGE_PREFIX = "anticloud:uploads:";
/**
 * The server allows a fixed number of uploads per minute (lib/rate-limit.ts).
 * A large folder upload hits it: instead of failing every remaining file,
 * the whole queue pauses for the server's Retry-After and resumes on its own.
 * Each file gets this many rate-limited attempts before it is marked failed.
 */
const MAX_RATE_LIMIT_RETRIES = 5;
const DEFAULT_RETRY_AFTER_SECONDS = 30;
/**
 * Live antivirus status after upload: poll fast while a verdict is likely
 * soon, then slower. Stops at the verdict, when the item is dismissed, or
 * after the window that covers every retry of a scan job (~30 min).
 */
const SCAN_POLL_FAST_MS = 3_000;
const SCAN_POLL_SLOW_MS = 10_000;
const SCAN_POLL_FAST_FOR_MS = 2 * 60_000;
const SCAN_WATCH_MAX_MS = 45 * 60_000;

export type UploadStatus = "queued" | "uploading" | "success" | "error" | "interrupted";

export interface UploadTask {
  id: string;
  /** Name the file is stored under (differs from the picked file on "keep both"). */
  name: string;
  /** Picked file's own name, when `name` was changed; a retry must match it. */
  sourceName?: string;
  /** Upload as a new version of this existing file instead of a new file. */
  replaceFileId?: string;
  size: number;
  type: string;
  /** Full destination folder path. */
  folderPath: string;
  visibility: "PUBLIC" | "PRIVATE";
  /** Absolute ISO expiry, or null for none. */
  expiresAt: string | null;
  hasPassword: boolean;
  status: UploadStatus;
  progress: number;
  error?: string;
  /** Id of the created file, once uploaded. */
  fileId?: string;
  /** Antivirus verdict of the uploaded content (plan/phase-25); PENDING while scanning. */
  scanStatus?: ScanStatus | null;
  /** Where a PENDING scan stands. */
  scanPhase?: ScanPhase;
}

export interface UploadOptions {
  visibility: "PUBLIC" | "PRIVATE";
  password: string;
  expiresAt: string | null;
}

interface UploadState {
  userId: string | null;
  tasks: UploadTask[];
  /** Bumped after each successful upload, so listings know to refresh. */
  completed: number;
}

export const useUploads = create<UploadState>(() => ({
  userId: null,
  tasks: [],
  completed: 0,
}));

// Non-serializable per-task data stays out of the store.
const files = new Map<string, File>();
const passwords = new Map<string, string>();
const requests = new Map<string, XMLHttpRequest>();
const rateLimitHits = new Map<string, number>();
// Queue-wide pause after a 429, so parallel slots do not keep hammering.
let pausedUntil = 0;
let resumeTimer: ReturnType<typeof setTimeout> | null = null;
// Outcome of the current batch, reported once the queue drains.
let batchOk = 0;
let batchFailed = 0;

const isActive = (t: UploadTask) => t.status === "queued" || t.status === "uploading";

function patch(id: string, changes: Partial<UploadTask>) {
  useUploads.setState((s) => ({
    tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...changes } : t)),
  }));
}

function releaseTask(id: string) {
  requests.get(id)?.abort();
  requests.delete(id);
  files.delete(id);
  passwords.delete(id);
  rateLimitHits.delete(id);
}

function pauseQueue(seconds: number) {
  pausedUntil = Math.max(pausedUntil, Date.now() + seconds * 1000);
  if (resumeTimer) clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    pump();
  }, pausedUntil - Date.now());
}

/** Save unfinished items so a reload can report and retry them. */
function persist() {
  const { userId, tasks } = useUploads.getState();
  if (!userId) return;
  const key = STORAGE_PREFIX + userId;
  const unfinished = tasks
    .filter((t) => isActive(t) || t.status === "interrupted")
    .map((t) => ({ ...t, status: "interrupted" as const, progress: 0, error: undefined }));
  try {
    if (unfinished.length > 0) localStorage.setItem(key, JSON.stringify(unfinished));
    else localStorage.removeItem(key);
  } catch {
    // Storage full or disabled: recovery after reload is best-effort.
  }
}

/** Load the signed-in user's interrupted uploads (once per user). */
export function hydrateUploads(userId: string) {
  const state = useUploads.getState();
  if (state.userId === userId) return;
  // Another account in this tab: its uploads are not ours to show.
  for (const t of state.tasks) releaseTask(t.id);
  let stored: UploadTask[] = [];
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + userId);
    if (raw) stored = JSON.parse(raw) as UploadTask[];
  } catch {
    stored = [];
  }
  useUploads.setState({ userId, tasks: Array.isArray(stored) ? stored : [] });
}

function drainCheck() {
  if (useUploads.getState().tasks.some(isActive)) return;
  if (batchFailed > 0) {
    toast.error(
      `${batchFailed} upload${batchFailed === 1 ? "" : "s"} failed`,
      { description: batchOk > 0 ? `${batchOk} completed.` : undefined },
    );
  } else if (batchOk > 0) {
    toast.success(`${batchOk} file${batchOk === 1 ? "" : "s"} uploaded`);
  }
  batchOk = 0;
  batchFailed = 0;
}

function finish(id: string, changes: Partial<UploadTask>) {
  requests.delete(id);
  patch(id, changes);
  persist();
  pump();
  drainCheck();
}

function start(task: UploadTask) {
  const file = files.get(task.id);
  if (!file) {
    batchFailed++;
    finish(task.id, { status: "error", error: "File is no longer available. Choose it again." });
    return;
  }

  const xhr = new XMLHttpRequest();
  requests.set(task.id, xhr);
  patch(task.id, { status: "uploading", progress: 0, error: undefined });

  if (task.replaceFileId) {
    // New version of an existing file: it keeps its name, sharing, password
    // and expiry; the previous content stays in its version history.
    xhr.open("PUT", `/api/files/${encodeURIComponent(task.replaceFileId)}/replace`, true);
    xhr.setRequestHeader("Content-Type", task.type || "application/octet-stream");
  } else {
    xhr.open("POST", "/api/files/upload", true);
    // Headers are ASCII-only: names and folders travel URI-encoded and the
    // server decodes them, so non-Latin file names survive intact.
    xhr.setRequestHeader("X-Display-Name", encodeURIComponent(task.name));
    xhr.setRequestHeader("Content-Type", task.type || "application/octet-stream");
    xhr.setRequestHeader("X-Folder-Path", encodeURIComponent(task.folderPath));
    xhr.setRequestHeader("X-Visibility", task.visibility);
    const password = passwords.get(task.id);
    if (password) xhr.setRequestHeader("X-File-Password", encodeURIComponent(password));
    if (task.expiresAt) xhr.setRequestHeader("X-Expires-At", task.expiresAt);
  }

  let lastPct = 0;
  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    const pct = Math.round((event.loaded / event.total) * 100);
    if (pct !== lastPct) {
      lastPct = pct;
      patch(task.id, { progress: pct });
    }
  };

  xhr.onload = () => {
    if (xhr.status === 201 || (task.replaceFileId && xhr.status === 200)) {
      files.delete(task.id);
      passwords.delete(task.id);
      rateLimitHits.delete(task.id);
      batchOk++;
      useUploads.setState((s) => ({ completed: s.completed + 1 }));
      // The server reports identical files the user can already see, and
      // whether the new content still awaits its antivirus scan.
      let fileId: string | undefined;
      let scanStatus: ScanStatus | null = null;
      try {
        const res = JSON.parse(xhr.responseText) as {
          id?: string;
          duplicates?: { displayName: string; folderPath: string }[];
          scanStatus?: ScanStatus | null;
        };
        fileId = res.id;
        scanStatus = res.scanStatus ?? null;
        const dup = res.duplicates?.[0];
        if (dup) {
          toast.info(`"${task.name}" is identical to "${dup.displayName}" in ${dup.folderPath}.`);
        }
      } catch {
        // Response without a body is fine.
      }
      const scanning = scanStatus === "PENDING" && !!fileId;
      finish(task.id, {
        status: "success",
        progress: 100,
        fileId,
        scanStatus: scanning ? "PENDING" : null,
        scanPhase: scanning ? "queued" : undefined,
      });
      if (scanning) watchScan(task.id, fileId!);
      return;
    }
    if (xhr.status === 429) {
      const hits = (rateLimitHits.get(task.id) ?? 0) + 1;
      if (hits <= MAX_RATE_LIMIT_RETRIES) {
        rateLimitHits.set(task.id, hits);
        requests.delete(task.id);
        // Back in line; `queued` keeps the batch open, so no toast fires yet.
        patch(task.id, {
          status: "queued",
          progress: 0,
          error: "Upload limit reached. Resuming automatically…",
        });
        pauseQueue(Number(xhr.getResponseHeader("Retry-After")) || DEFAULT_RETRY_AFTER_SECONDS);
        return;
      }
    }
    let error = "Upload failed";
    try {
      error = (JSON.parse(xhr.responseText) as { message?: string }).message || error;
    } catch {}
    if (xhr.status === 429) error = "Upload rate limit exceeded. Wait a moment, then retry.";
    batchFailed++;
    finish(task.id, { status: "error", error });
  };

  xhr.onerror = () => {
    batchFailed++;
    finish(task.id, { status: "error", error: "Network error" });
  };

  xhr.send(file);
}

/** Start queued items while parallel slots are free. */
function pump() {
  if (Date.now() < pausedUntil) return;
  // Re-read live state each turn: `start` can re-enter `pump` when it fails
  // synchronously, and always moves the item out of "queued", so this ends.
  for (;;) {
    const { tasks } = useUploads.getState();
    if (tasks.filter((t) => t.status === "uploading").length >= MAX_PARALLEL_UPLOADS) return;
    const next = tasks.find((t) => t.status === "queued");
    if (!next) return;
    start(next);
  }
}

/**
 * Random id for client-side bookkeeping. `crypto.randomUUID` exists only in
 * secure contexts (HTTPS / localhost), so it throws when the app is opened over
 * plain HTTP on a LAN address; `getRandomValues` works everywhere.
 */
export function newClientId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export interface UploadEntry {
  file: File;
  folderPath: string;
  /** Store under this name instead of the file's own ("keep both"). */
  name?: string;
  /** Upload as a new version of this file ("replace"). */
  replaceFileId?: string;
}

/**
 * Follow an uploaded file's antivirus scan until its verdict. One request at
 * a time: the next poll is scheduled only after the previous one returned.
 * On a verdict, `completed` is bumped so listings refresh their scan badges.
 */
function watchScan(taskId: string, fileId: string) {
  const startedAt = Date.now();
  const stillWatched = () =>
    useUploads.getState().tasks.some((t) => t.id === taskId && t.scanStatus === "PENDING");

  const poll = async () => {
    if (!stillWatched()) return;
    try {
      const { scanStatus, phase } = unwrap(await getScanStatus({ fileId }));
      if (!stillWatched()) return;
      if (scanStatus !== "PENDING") {
        patch(taskId, { scanStatus, scanPhase: undefined });
        useUploads.setState((s) => ({ completed: s.completed + 1 }));
        return;
      }
      if (phase) patch(taskId, { scanPhase: phase });
    } catch (err) {
      /** Deleted meanwhile or access lost: nothing left to report. */
      const code = (err as { code?: string } | null)?.code;
      if (code === "NOT_FOUND" || code === "FORBIDDEN" || code === "UNAUTHORIZED") {
        patch(taskId, { scanStatus: null, scanPhase: undefined });
        return;
      }
      /** Anything else is treated as transient: keep polling. */
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed < SCAN_WATCH_MAX_MS) {
      setTimeout(poll, elapsed < SCAN_POLL_FAST_FOR_MS ? SCAN_POLL_FAST_MS : SCAN_POLL_SLOW_MS);
    }
  };
  setTimeout(poll, SCAN_POLL_FAST_MS);
}

/** Queue files for upload; returns at once, uploads run in the background. */
export function enqueueUploads(entries: UploadEntry[], options: UploadOptions) {
  const added: UploadTask[] = entries.map(({ file, folderPath, name, replaceFileId }) => {
    const id = newClientId();
    files.set(id, file);
    if (options.password && !replaceFileId) passwords.set(id, options.password);
    return {
      id,
      name: name ?? file.name,
      sourceName: name && name !== file.name ? file.name : undefined,
      replaceFileId,
      size: file.size,
      type: file.type,
      folderPath,
      visibility: options.visibility,
      expiresAt: replaceFileId ? null : options.expiresAt,
      hasPassword: !!options.password && !replaceFileId,
      status: "queued",
      progress: 0,
    };
  });
  useUploads.setState((s) => ({ tasks: [...s.tasks, ...added] }));
  persist();
  pump();
}

/** Cancel an item: abort its request and drop it (the server discards partial data). */
export function cancelUpload(id: string) {
  releaseTask(id);
  useUploads.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
  persist();
  pump();
  drainCheck();
}

/** Cancel everything still queued or uploading. */
export function cancelAllUploads() {
  const ids = useUploads.getState().tasks.filter(isActive).map((t) => t.id);
  for (const id of ids) releaseTask(id);
  useUploads.setState((s) => ({ tasks: s.tasks.filter((t) => !ids.includes(t.id)) }));
  persist();
  batchOk = 0;
  batchFailed = 0;
}

/** Remove finished, failed and interrupted items from the list. */
export function clearInactiveUploads() {
  const { tasks } = useUploads.getState();
  for (const t of tasks) if (!isActive(t)) releaseTask(t.id);
  useUploads.setState({ tasks: tasks.filter(isActive) });
  persist();
}

/** Remove one finished, failed or interrupted item. */
export function dismissUpload(id: string) {
  releaseTask(id);
  useUploads.setState((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) }));
  persist();
}

/**
 * Retry a failed or interrupted item. Interrupted items lost their File on
 * reload, so `file` must be the same file again (name and size must match).
 * Returns an error message, or null once queued.
 */
export function retryUpload(id: string, file?: File): string | null {
  const task = useUploads.getState().tasks.find((t) => t.id === id);
  if (!task || isActive(task)) return null;
  if (file) {
    const expected = task.sourceName ?? task.name;
    if (file.name !== expected || file.size !== task.size) {
      return `Choose "${expected}" (the same file) to retry.`;
    }
    files.set(id, file);
  }
  if (!files.has(id)) return `Choose "${task.sourceName ?? task.name}" again to retry.`;
  if (task.hasPassword && !passwords.has(id)) {
    return "The access password is not kept after a reload. Upload this file again from the Upload dialog.";
  }
  if (task.expiresAt && new Date(task.expiresAt).getTime() <= Date.now()) {
    return "Its expiration date has passed. Upload this file again with a new expiration.";
  }
  patch(id, { status: "queued", progress: 0, error: undefined });
  persist();
  pump();
  return null;
}

// Leaving the page kills in-flight requests: ask first.
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", (e) => {
    if (useUploads.getState().tasks.some(isActive)) {
      e.preventDefault();
      // Legacy browsers need returnValue set to show the prompt.
      e.returnValue = "";
    }
  });
}
