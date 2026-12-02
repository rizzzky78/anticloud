import { Readable } from "node:stream";
import type { Prisma } from "@prisma/client";
import { auth } from "./auth";
import { db } from "./db";
import { googleDriveEnabled } from "./env";
import { enqueueJob } from "./jobs";
import { getObjectStream } from "./storage";
import { hasDriveScope } from "./google-drive-scope";

/**
 * Google Drive mirror (plan/phase-24).
 *
 * A `DriveLink` row says "this file has a copy in its linker's Drive". Every
 * change is cascaded by one idempotent worker job (`DRIVE_SYNC`) that makes
 * the Drive copy match the file as it is NOW — name, folder, content, trash
 * state and sharing — so retries, duplicates and out-of-order events are all
 * harmless. Deletes carry the Drive id in the payload because the link row is
 * gone by the time the job runs.
 */

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD_API = "https://www.googleapis.com/upload/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Top-level folder in the user's My Drive that holds every mirrored file. */
const ROOT_FOLDER_NAME = "Anticloud";
const REQUEST_TIMEOUT_MS = 60_000;

export type DriveJobPayload =
  | { op: "sync"; fileId: string }
  | { op: "delete"; userId: string; driveFileId: string };

class DriveApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Not retryable: the user must reconnect Google Drive. */
class DriveAuthError extends Error {}

// ─── Tokens ──────────────────────────────────────────────────────────────────

/** Whether the user linked a Google account that granted the Drive scope. */
export async function getDriveConnection(userId: string) {
  if (!googleDriveEnabled) return null;
  return db.account.findFirst({
    where: { userId, providerId: "google" },
    select: { accountId: true, scope: true, createdAt: true },
  });
}

/** A fresh access token for the user's linked Google account (refreshed by Better-Auth). */
async function accessTokenFor(userId: string): Promise<string> {
  const account = await getDriveConnection(userId);
  if (!account) throw new DriveAuthError("Google Drive is not connected. Reconnect it in Settings.");
  if (!hasDriveScope(account.scope)) {
    throw new DriveAuthError("Google Drive access was not granted. Reconnect it in Settings.");
  }
  try {
    const { accessToken } = await auth.api.getAccessToken({
      body: { providerId: "google", userId },
    });
    if (accessToken) return accessToken;
  } catch {
    // Fall through: a revoked refresh token or a Google outage; retried by the job.
  }
  throw new Error("Could not obtain a Google access token. Reconnect Google Drive if this persists.");
}

// ─── Drive REST ──────────────────────────────────────────────────────────────

async function drive<T = unknown>(
  token: string,
  url: string,
  init: RequestInit & { allow404?: boolean } = {},
): Promise<T | null> {
  const { allow404, ...rest } = init;
  const res = await fetch(url, {
    ...rest,
    headers: { Authorization: `Bearer ${token}`, ...rest.headers },
    signal: rest.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (allow404 && res.status === 404) return null;
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      message = body.error?.message ?? message;
    } catch {
      // Non-JSON error body.
    }
    throw new DriveApiError(res.status, `Google Drive ${res.status}: ${message}`);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T | null;
}

/** Escape a value for a Drive search query string literal. */
function q(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function findOrCreateFolder(token: string, name: string, parentId: string): Promise<string> {
  const query = `name = ${q(name)} and mimeType = '${FOLDER_MIME}' and ${q(parentId)} in parents and trashed = false`;
  const found = await drive<{ files: { id: string }[] }>(
    token,
    `${API}/files?${new URLSearchParams({ q: query, fields: "files(id)", pageSize: "1", spaces: "drive" })}`,
  );
  if (found?.files[0]) return found.files[0].id;

  const created = await drive<{ id: string }>(token, `${API}/files?fields=id`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
  });
  return created!.id;
}

/** Drive folder id mirroring an app folder path (`/a/b` → Anticloud/a/b). */
async function ensureFolderPath(token: string, folderPath: string): Promise<string> {
  let parent = await findOrCreateFolder(token, ROOT_FOLDER_NAME, "root");
  for (const segment of folderPath.split("/").filter(Boolean)) {
    parent = await findOrCreateFolder(token, segment, parent);
  }
  return parent;
}

/**
 * Upload content with a resumable session (create when `driveFileId` is null,
 * otherwise a new revision of that file). The binary streams from storage.
 */
async function uploadContent(
  token: string,
  file: { displayName: string; mimeType: string; size: bigint; objectKey: string },
  target: { driveFileId: string } | { parentId: string },
): Promise<{ id: string; webViewLink: string }> {
  const isCreate = "parentId" in target;
  const init = await fetch(
    `${UPLOAD_API}/files${isCreate ? "" : `/${encodeURIComponent(target.driveFileId)}`}?uploadType=resumable`,
    {
      method: isCreate ? "POST" : "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": file.mimeType,
        "X-Upload-Content-Length": file.size.toString(),
      },
      body: JSON.stringify(
        isCreate ? { name: file.displayName, parents: [target.parentId] } : {},
      ),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  const session = init.headers.get("location");
  if (!init.ok || !session) {
    throw new DriveApiError(init.status, `Google Drive ${init.status}: could not start upload`);
  }

  const body = Readable.toWeb(await getObjectStream(file.objectKey)) as ReadableStream;
  // ponytail: one PUT for the whole object; chunked resume if very large files time out.
  const res = await fetch(`${session}&fields=id,webViewLink`, {
    method: "PUT",
    headers: { "Content-Type": file.mimeType, "Content-Length": file.size.toString() },
    body,
    // Required by Node fetch for streaming request bodies.
    duplex: "half",
  } as RequestInit);
  if (!res.ok) throw new DriveApiError(res.status, `Google Drive ${res.status}: upload failed`);
  return (await res.json()) as { id: string; webViewLink: string };
}

async function applySharing(token: string, driveFileId: string, sharing: "PUBLIC" | "PRIVATE") {
  const base = `${API}/files/${encodeURIComponent(driveFileId)}/permissions`;
  if (sharing === "PUBLIC") {
    // Idempotent: Drive reuses the single "anyoneWithLink" permission.
    await drive(token, `${base}?fields=id`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "reader", type: "anyone" }),
    });
  } else {
    await drive(token, `${base}/anyoneWithLink`, { method: "DELETE", allow404: true });
  }
}

// ─── Reconcile ───────────────────────────────────────────────────────────────

type DriveMeta = { id: string; name: string; parents?: string[]; trashed: boolean; webViewLink: string };

/** Make the Drive copy of one file match its current state. Idempotent. */
async function syncFile(fileId: string): Promise<Prisma.InputJsonValue> {
  const link = await db.driveLink.findUnique({
    where: { fileId },
    include: {
      file: {
        select: {
          displayName: true,
          folderPath: true,
          mimeType: true,
          size: true,
          objectKey: true,
          deletedAt: true,
        },
      },
    },
  });
  if (!link) return { skipped: "not linked" };
  const { file } = link;

  try {
    const token = await accessTokenFor(link.userId);
    let meta = link.driveFileId
      ? await drive<DriveMeta>(
          token,
          `${API}/files/${encodeURIComponent(link.driveFileId)}?fields=id,name,parents,trashed,webViewLink`,
          { allow404: true },
        )
      : null;

    // Never uploaded, or removed from Drive by the user: (re)create it,
    // unless the file is in the recycle bin — it is recreated on restore.
    if (!meta && file.deletedAt) {
      await db.driveLink.update({
        where: { id: link.id },
        data: { driveFileId: null, webViewLink: null, syncedObjectKey: null, status: "SYNCED", lastError: null, syncedAt: new Date() },
      });
      return { fileId, state: "trashed" };
    }

    const parentId = await ensureFolderPath(token, file.folderPath);
    let syncedObjectKey = link.syncedObjectKey;

    if (!meta) {
      const created = await uploadContent(token, file, { parentId });
      meta = { id: created.id, webViewLink: created.webViewLink, name: file.displayName, parents: [parentId], trashed: false };
      syncedObjectKey = file.objectKey;
    } else if (syncedObjectKey !== file.objectKey) {
      await uploadContent(token, file, { driveFileId: meta.id });
      syncedObjectKey = file.objectKey;
    }

    // Name, folder and trash state in one metadata patch.
    const trashed = !!file.deletedAt;
    const params = new URLSearchParams({ fields: "id,webViewLink" });
    const patch: Record<string, unknown> = {};
    if (meta.name !== file.displayName) patch.name = file.displayName;
    if (meta.trashed !== trashed) patch.trashed = trashed;
    if (!meta.parents?.includes(parentId)) {
      params.set("addParents", parentId);
      if (meta.parents?.length) params.set("removeParents", meta.parents.join(","));
    }
    if (Object.keys(patch).length > 0 || params.has("addParents")) {
      await drive(token, `${API}/files/${encodeURIComponent(meta.id)}?${params}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
    }

    await applySharing(token, meta.id, link.sharing);

    await db.driveLink.update({
      where: { id: link.id },
      data: {
        driveFileId: meta.id,
        webViewLink: meta.webViewLink,
        syncedObjectKey,
        status: "SYNCED",
        lastError: null,
        syncedAt: new Date(),
      },
    });
    return { fileId, driveFileId: meta.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Google Drive sync failed";
    await db.driveLink
      .update({ where: { id: link.id }, data: { status: "ERROR", lastError: message.slice(0, 500) } })
      .catch(() => {});
    // Auth problems need the user; retrying would only burn attempts.
    if (err instanceof DriveAuthError) return { fileId, error: message };
    throw err;
  }
}

/** Remove a Drive copy (also used directly when unlinking). 404 counts as done. */
export async function deleteDriveFile(userId: string, driveFileId: string): Promise<Prisma.InputJsonValue> {
  let token: string;
  try {
    token = await accessTokenFor(userId);
  } catch (err) {
    // Disconnected: the copy stays in the user's Drive, nothing we can do.
    if (err instanceof DriveAuthError) return { skipped: err.message };
    throw err;
  }
  await drive(token, `${API}/files/${encodeURIComponent(driveFileId)}`, {
    method: "DELETE",
    allow404: true,
  });
  return { deleted: driveFileId };
}

/** Worker entry point for `DRIVE_SYNC` jobs. */
export async function runDriveJob(payload: DriveJobPayload): Promise<Prisma.InputJsonValue> {
  if (!googleDriveEnabled) return { skipped: "Google Drive integration disabled" };
  return payload.op === "delete"
    ? deleteDriveFile(payload.userId, payload.driveFileId)
    : syncFile(payload.fileId);
}

// ─── Cascade triggers (called from actions / lib) ────────────────────────────

/**
 * Queue a reconcile for every linked file matching `where`. Skips files that
 * already have a sync waiting (it will read the latest state anyway). Never
 * throws: a Drive hiccup must not fail the user's action.
 */
export async function queueDriveSync(where: Prisma.DriveLinkWhereInput): Promise<void> {
  if (!googleDriveEnabled) return;
  try {
    const links = await db.driveLink.findMany({ where, select: { fileId: true } });
    for (const { fileId } of links) {
      const waiting = await db.job.findFirst({
        where: {
          type: "DRIVE_SYNC",
          status: { in: ["PENDING", "FAILED"] },
          payload: { path: ["fileId"], equals: fileId },
        },
        select: { id: true },
      });
      if (!waiting) {
        await enqueueJob({ type: "DRIVE_SYNC", payload: { op: "sync", fileId }, maxAttempts: 6 });
      }
    }
  } catch (err) {
    console.error("[drive] Failed to queue sync:", err);
  }
}

/** Shorthand for one or more file ids. */
export function queueDriveSyncFiles(...fileIds: string[]): Promise<void> {
  return queueDriveSync({ fileId: { in: fileIds } });
}

/** Linked files whose folder is `path` or below (folder rename/move/delete). */
export function queueDriveSyncSubtree(path: string): Promise<void> {
  return queueDriveSync({
    file: { OR: [{ folderPath: path }, { folderPath: { startsWith: `${path}/` } }] },
  });
}

/**
 * Queue removal of a file's Drive copy. Call BEFORE the file row is deleted
 * (the link cascades with it). Never throws.
 */
export async function queueDriveDelete(fileId: string): Promise<void> {
  if (!googleDriveEnabled) return;
  try {
    const link = await db.driveLink.findUnique({
      where: { fileId },
      select: { userId: true, driveFileId: true },
    });
    if (!link?.driveFileId) return;
    await enqueueJob({
      type: "DRIVE_SYNC",
      payload: { op: "delete", userId: link.userId, driveFileId: link.driveFileId },
      maxAttempts: 6,
    });
  } catch (err) {
    console.error("[drive] Failed to queue delete:", err);
  }
}

/** Revoke the user's Google grant at Google (on disconnect). Best effort. */
export async function revokeGoogleGrant(userId: string): Promise<void> {
  try {
    const token = await accessTokenFor(userId);
    await fetch(`https://oauth2.googleapis.com/revoke?${new URLSearchParams({ token })}`, {
      method: "POST",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Already revoked or unreachable; unlinking locally still proceeds.
  }
}
