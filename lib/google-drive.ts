import { auth as googleAuth, drive as googleDrive, type drive_v3 } from "@googleapis/drive";
import type { Prisma } from "@prisma/client";
import { auth } from "./auth";
import { db } from "./db";
import { googleDriveEnabled } from "./env";
import { enqueueJob } from "./jobs";
import { getObjectStream } from "./storage";
import { hasDriveScope } from "./google-drive-scope";
import { scanBlock } from "./scan";

/**
 * Google Drive mirror (plan/phase-24).
 *
 * A `DriveLink` row says "this file has a copy in its linker's Drive". Every
 * change is cascaded by one idempotent worker job (`DRIVE_SYNC`) that makes
 * the Drive copy match the file as it is NOW — name, folder, content, trash
 * state and sharing — so retries, duplicates and out-of-order events are all
 * harmless. Deletes carry the Drive id in the payload because the link row is
 * gone by the time the job runs.
 *
 * Drive calls go through Google's official SDK (`@googleapis/drive`); the
 * OAuth tokens themselves are owned and refreshed by Better-Auth.
 */

const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Top-level folder in the user's My Drive that holds every mirrored file. */
const ROOT_FOLDER_NAME = "Anticloud";
const REQUEST_TIMEOUT_MS = 60_000;

export type DriveJobPayload =
  | { op: "sync"; fileId: string }
  | { op: "delete"; userId: string; driveFileId: string };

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

// ─── Drive client (official SDK) ─────────────────────────────────────────────

/** A Drive v3 client acting as the user. Token refresh stays with Better-Auth. */
function driveClient(accessToken: string): drive_v3.Drive {
  const oauth = new googleAuth.OAuth2();
  oauth.setCredentials({ access_token: accessToken });
  return googleDrive({ version: "v3", auth: oauth, timeout: REQUEST_TIMEOUT_MS });
}

/** HTTP status of an SDK (Gaxios) error, if any. */
function statusOf(err: unknown): number | undefined {
  const e = err as { status?: number; response?: { status?: number } };
  return e?.status ?? e?.response?.status;
}

/** Resolve to null on 404 (file gone), rethrow anything else. */
async function or404<T>(promise: Promise<T>): Promise<T | null> {
  try {
    return await promise;
  } catch (err) {
    if (statusOf(err) === 404) return null;
    throw err;
  }
}

/** Escape a value for a Drive search query string literal. */
function q(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

async function findOrCreateFolder(api: drive_v3.Drive, name: string, parentId: string): Promise<string> {
  const { data } = await api.files.list({
    q: `name = ${q(name)} and mimeType = '${FOLDER_MIME}' and ${q(parentId)} in parents and trashed = false`,
    fields: "files(id)",
    pageSize: 1,
    spaces: "drive",
  });
  const existing = data.files?.[0]?.id;
  if (existing) return existing;

  const created = await api.files.create({
    requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] },
    fields: "id",
  });
  return created.data.id!;
}

/** Drive folder id mirroring an app folder path (`/a/b` → Anticloud/a/b). */
async function ensureFolderPath(api: drive_v3.Drive, folderPath: string): Promise<string> {
  let parent = await findOrCreateFolder(api, ROOT_FOLDER_NAME, "root");
  for (const segment of folderPath.split("/").filter(Boolean)) {
    parent = await findOrCreateFolder(api, segment, parent);
  }
  return parent;
}

type StoredContent = { displayName: string; mimeType: string; objectKey: string };

/** Create the Drive file with its content, streamed from storage. */
async function createWithContent(api: drive_v3.Drive, file: StoredContent, parentId: string) {
  // ponytail: SDK multipart upload of a stream; switch to chunked resumable
  // sessions if very large files start timing out.
  const { data } = await api.files.create({
    requestBody: { name: file.displayName, parents: [parentId] },
    media: { mimeType: file.mimeType, body: await getObjectStream(file.objectKey) },
    fields: "id,webViewLink",
  });
  return { id: data.id!, webViewLink: data.webViewLink ?? "" };
}

/** Upload new content as a new revision of an existing Drive file. */
async function updateContent(api: drive_v3.Drive, driveFileId: string, file: StoredContent) {
  await api.files.update({
    fileId: driveFileId,
    media: { mimeType: file.mimeType, body: await getObjectStream(file.objectKey) },
    fields: "id",
  });
}

async function applySharing(api: drive_v3.Drive, driveFileId: string, sharing: "PUBLIC" | "PRIVATE") {
  if (sharing === "PUBLIC") {
    // Idempotent: Drive reuses the single "anyoneWithLink" permission.
    await api.permissions.create({
      fileId: driveFileId,
      requestBody: { role: "reader", type: "anyone" },
      fields: "id",
    });
  } else {
    await or404(api.permissions.delete({ fileId: driveFileId, permissionId: "anyoneWithLink" }));
  }
}

// ─── Reconcile ───────────────────────────────────────────────────────────────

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
          objectKey: true,
          deletedAt: true,
          scanStatus: true,
          contentUploadedById: true,
          ownerId: true,
        },
      },
    },
  });
  if (!link) return { skipped: "not linked" };
  const { file } = link;
  /**
   * Blocked content (antivirus) is never pushed to Drive. Metadata, trash
   * state and sharing still sync; the content follows on a later sync once
   * the scan clears it, because `syncedObjectKey` is left unchanged.
   */
  const contentBlocked =
    scanBlock({ scanStatus: file.scanStatus, uploaderId: file.contentUploadedById ?? file.ownerId }, null) !== null;

  try {
    const api = driveClient(await accessTokenFor(link.userId));
    let meta: drive_v3.Schema$File | null = link.driveFileId
      ? ((await or404(
          api.files.get({ fileId: link.driveFileId, fields: "id,name,parents,trashed,webViewLink" }),
        ))?.data ?? null)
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
    if (!meta && contentBlocked) return { fileId, skipped: "content blocked by antivirus" };

    const parentId = await ensureFolderPath(api, file.folderPath);
    let syncedObjectKey = link.syncedObjectKey;

    if (!meta) {
      const created = await createWithContent(api, file, parentId);
      meta = { id: created.id, webViewLink: created.webViewLink, name: file.displayName, parents: [parentId], trashed: false };
      syncedObjectKey = file.objectKey;
    } else if (syncedObjectKey !== file.objectKey && !contentBlocked) {
      await updateContent(api, meta.id!, file);
      syncedObjectKey = file.objectKey;
    }
    const driveFileId = meta.id!;

    // Name, folder and trash state in one metadata update.
    const trashed = !!file.deletedAt;
    const requestBody: drive_v3.Schema$File = {};
    if (meta.name !== file.displayName) requestBody.name = file.displayName;
    if (!!meta.trashed !== trashed) requestBody.trashed = trashed;
    const move = !meta.parents?.includes(parentId);
    if (Object.keys(requestBody).length > 0 || move) {
      await api.files.update({
        fileId: driveFileId,
        requestBody,
        ...(move ? { addParents: parentId, removeParents: meta.parents?.join(",") || undefined } : {}),
        fields: "id",
      });
    }

    await applySharing(api, driveFileId, link.sharing);

    await db.driveLink.update({
      where: { id: link.id },
      data: {
        driveFileId,
        webViewLink: meta.webViewLink ?? null,
        syncedObjectKey,
        status: "SYNCED",
        lastError: null,
        syncedAt: new Date(),
      },
    });
    return { fileId, driveFileId };
  } catch (err) {
    const status = statusOf(err);
    const message =
      (err instanceof Error ? err.message : "Google Drive sync failed") +
      (status && !(err instanceof Error && err.message.includes(String(status))) ? ` (HTTP ${status})` : "");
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
  let api: drive_v3.Drive;
  try {
    api = driveClient(await accessTokenFor(userId));
  } catch (err) {
    // Disconnected: the copy stays in the user's Drive, nothing we can do.
    if (err instanceof DriveAuthError) return { skipped: err.message };
    throw err;
  }
  await or404(api.files.delete({ fileId: driveFileId }));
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
    await new googleAuth.OAuth2().revokeToken(await accessTokenFor(userId));
  } catch {
    // Already revoked or unreachable; unlinking locally still proceeds.
  }
}
