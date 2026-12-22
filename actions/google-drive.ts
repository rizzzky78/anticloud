"use server";

import { z } from "zod";
import { googleDriveEnabled } from "@/lib/env";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { api, call } from "@/lib/api/client";

/**
 * Google Drive integration (plan/phase-24), served by the Rust API (R11.4, `/api/v1/drive/*`
 * and `/api/v1/files/{id}/drive*`). Consent = linking a Google account (Settings, Better-Auth).
 * Only the file's owner can mirror it to their own Drive; the copy is then managed by the
 * linking user.
 *
 * Rust answers `404` for every Drive route while the integration is disabled. These wrappers
 * keep the results the components were built for: `getDriveStatus` reports `enabled: false`,
 * `getFileDriveState` the empty state, and mutations the same `400` as before.
 */

const sharingSchema = z.enum(["PRIVATE", "PUBLIC"]);
const fileIdSchema = z.object({ fileId: z.string().min(1) });

const DISABLED_MESSAGE = "Google Drive integration is not configured on this server";

async function requireSession() {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();
  return session;
}

/** Mutations on a server without Drive: signed-out callers still get `401` first, as before. */
async function requireEnabled() {
  if (!googleDriveEnabled) {
    await requireSession();
    throw AppError.badRequest(DISABLED_MESSAGE);
  }
}

// ─── Account ─────────────────────────────────────────────────────────────────

export interface DriveStatus {
  enabled: boolean;
  connected: boolean;
  /** Linked, but the Drive checkbox was unticked on Google's consent screen. */
  scopeMissing: boolean;
  linkedFiles: number;
  failedFiles: number;
}

const DISABLED_STATUS: DriveStatus = {
  enabled: false,
  connected: false,
  scopeMissing: false,
  linkedFiles: 0,
  failedFiles: 0,
};

export const getDriveStatus = safeAction(async (): Promise<DriveStatus> => {
  try {
    const status = await call(api.GET("/api/v1/drive/status"));
    return {
      enabled: status.enabled,
      connected: status.connected,
      scopeMissing: status.scopeMissing,
      linkedFiles: status.linkedFiles,
      failedFiles: status.failedFiles,
    };
  } catch (err) {
    /** `404` = the integration is not configured on this server. */
    if (err instanceof AppError && err.code === "NOT_FOUND") return DISABLED_STATUS;
    throw err;
  }
});

/** Re-queue every failed link of the caller (e.g. after reconnecting). */
export const retryFailedDriveSyncs = safeAction(async () => {
  await requireEnabled();
  const { queued } = await call(api.POST("/api/v1/drive/retry-failed"));
  return { queued };
});

/**
 * Disconnect Google Drive: optionally delete the Drive copies, revoke the
 * grant at Google, unlink the account and drop every link.
 */
export const disconnectGoogleDrive = safeAction(async (payload: unknown) => {
  await requireEnabled();
  const { removeCopies } = z.object({ removeCopies: z.boolean() }).parse(payload);
  const { unlinked, removed, failed } = await call(
    api.POST("/api/v1/drive/disconnect", { body: { removeCopies } }),
  );
  return { unlinked, removed, failed };
});

// ─── Per file ────────────────────────────────────────────────────────────────

export interface FileDriveState {
  enabled: boolean;
  /** The viewer may link this file (owns it). */
  canLink: boolean;
  connected: boolean;
  hasPassword: boolean;
  link: {
    /** The viewer holds the Drive copy and may manage it. */
    mine: boolean;
    status: "PENDING" | "SYNCED" | "ERROR";
    sharing: "PRIVATE" | "PUBLIC";
    webViewLink: string | null;
    lastError: string | null;
    syncedAt: string | null;
  } | null;
}

/** Drive state of a file for the detail page. Requires read access. */
export const getFileDriveState = safeAction(async (payload: unknown): Promise<FileDriveState> => {
  await requireSession();
  const { fileId } = fileIdSchema.parse(payload);
  if (!googleDriveEnabled) {
    return { enabled: false, canLink: false, connected: false, hasPassword: false, link: null };
  }

  const state = await call(
    api.GET("/api/v1/files/{id}/drive", { params: { path: { id: fileId } } }),
  );
  const link = state.link;
  return {
    enabled: state.enabled,
    canLink: state.canLink,
    connected: state.connected,
    hasPassword: state.hasPassword,
    link: link
      ? {
          mine: link.mine,
          status: link.status,
          sharing: link.sharing,
          webViewLink: link.webViewLink ?? null,
          lastError: link.lastError ?? null,
          syncedAt: link.syncedAt ?? null,
        }
      : null,
  };
});

/** Mirror one of the caller's files to their Google Drive. */
export const linkFileToDrive = safeAction(async (payload: unknown) => {
  await requireEnabled();
  const { fileId, sharing } = z
    .object({ fileId: z.string().min(1), sharing: sharingSchema })
    .parse(payload);
  await call(
    api.POST("/api/v1/files/{id}/drive/link", { params: { path: { id: fileId } }, body: { sharing } }),
  );
  return { fileId };
});

/** Switch the Drive copy between private and public-link sharing. */
export const setDriveSharing = safeAction(async (payload: unknown) => {
  await requireEnabled();
  const { fileId, sharing } = z
    .object({ fileId: z.string().min(1), sharing: sharingSchema })
    .parse(payload);
  await call(
    api.PUT("/api/v1/files/{id}/drive/sharing", { params: { path: { id: fileId } }, body: { sharing } }),
  );
  return { fileId };
});

/** Re-run the sync for a link (after an error). */
export const retryDriveSync = safeAction(async (payload: unknown) => {
  await requireEnabled();
  const { fileId } = fileIdSchema.parse(payload);
  await call(api.POST("/api/v1/files/{id}/drive/retry", { params: { path: { id: fileId } } }));
  return { fileId };
});

/** Stop mirroring a file; optionally delete its copy from Google Drive. */
export const unlinkFileFromDrive = safeAction(async (payload: unknown) => {
  await requireEnabled();
  const { fileId, removeCopy } = z
    .object({ fileId: z.string().min(1), removeCopy: z.boolean() })
    .parse(payload);
  await call(
    api.DELETE("/api/v1/files/{id}/drive/link", {
      params: { path: { id: fileId }, query: { removeCopy } },
    }),
  );
  return { fileId };
});
