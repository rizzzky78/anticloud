import { describe, expect, it } from "vitest";
import {
  disconnectGoogleDrive,
  getDriveStatus,
  getFileDriveState,
  linkFileToDrive,
  retryDriveSync,
  retryFailedDriveSyncs,
  setDriveSharing,
  unlinkFileFromDrive,
} from "@/actions/google-drive";
import { db } from "@/lib/db";
import { googleDriveEnabled } from "@/lib/env";
import {
  getDriveConnection,
  queueDriveDelete,
  queueDriveSync,
  queueDriveSyncFiles,
  queueDriveSyncSubtree,
  revokeGoogleGrant,
  runDriveJob,
} from "@/lib/google-drive";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile } from "../../../helpers";

const DISABLED = "Google Drive integration is not configured on this server";

describe("Google Drive while the integration is disabled (default test env)", () => {
  it("runs with GOOGLE_CLIENT_ID/SECRET unset", () => {
    expect(googleDriveEnabled).toBe(false);
  });

  it("requires a session for every action", async () => {
    actAsAnonymous();
    expectErr(await getDriveStatus(), "UNAUTHORIZED");
    expectErr(await getFileDriveState({ fileId: "f" }), "UNAUTHORIZED");
    expectErr(await retryFailedDriveSyncs(), "UNAUTHORIZED");
    expectErr(await disconnectGoogleDrive({ removeCopies: false }), "UNAUTHORIZED");
    expectErr(await linkFileToDrive({ fileId: "f", sharing: "PRIVATE" }), "UNAUTHORIZED");
    expectErr(await setDriveSharing({ fileId: "f", sharing: "PUBLIC" }), "UNAUTHORIZED");
    expectErr(await retryDriveSync({ fileId: "f" }), "UNAUTHORIZED");
    expectErr(await unlinkFileFromDrive({ fileId: "f", removeCopy: true }), "UNAUTHORIZED");
  });

  it("reports a disabled status and an empty per-file state", async () => {
    const user = await createUser();
    actAs(user);
    const file = await uploadFile({ name: "drive.txt" });
    expect(expectOk(await getDriveStatus())).toEqual({
      enabled: false,
      connected: false,
      scopeMissing: false,
      linkedFiles: 0,
      failedFiles: 0,
    });
    const none = { enabled: false, canLink: false, connected: false, hasPassword: false, link: null };
    expect(expectOk(await getFileDriveState({ fileId: file.id }))).toEqual(none);
    // No access check is reached while disabled, so unknown ids answer the same.
    expect(expectOk(await getFileDriveState({ fileId: "missing" }))).toEqual(none);
    expectErr(await getFileDriveState({ fileId: "" }), "BAD_REQUEST");
  });

  it("refuses every mutation with BAD_REQUEST and writes nothing", async () => {
    const user = await createUser();
    actAs(user);
    const file = await uploadFile({ name: "mirror.txt" });
    expectErr(await retryFailedDriveSyncs(), "BAD_REQUEST", DISABLED);
    expectErr(await disconnectGoogleDrive({ removeCopies: true }), "BAD_REQUEST", DISABLED);
    expectErr(await linkFileToDrive({ fileId: file.id, sharing: "PRIVATE" }), "BAD_REQUEST", DISABLED);
    expectErr(await setDriveSharing({ fileId: file.id, sharing: "PUBLIC" }), "BAD_REQUEST", DISABLED);
    expectErr(await retryDriveSync({ fileId: file.id }), "BAD_REQUEST", DISABLED);
    expectErr(await unlinkFileFromDrive({ fileId: file.id, removeCopy: false }), "BAD_REQUEST", DISABLED);
    expect(await db.driveLink.count()).toBe(0);
    expect(await db.job.count({ where: { type: "DRIVE_SYNC" } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: { startsWith: "drive." } } })).toBe(0);
  });

  it("lib/google-drive disabled paths are inert", async () => {
    const user = await createUser();
    actAs(user);
    const file = await uploadFile({ name: "inert.txt", folderPath: "/inert" });
    // Even a stray link row does not make anything queue.
    await db.driveLink.create({ data: { fileId: file.id, userId: user.id, sharing: "PRIVATE", driveFileId: "drive-123" } });

    expect(await getDriveConnection(user.id)).toBeNull();
    expect(await runDriveJob({ op: "sync", fileId: file.id })).toEqual({ skipped: "Google Drive integration disabled" });
    expect(await runDriveJob({ op: "delete", userId: user.id, driveFileId: "drive-123" })).toEqual({
      skipped: "Google Drive integration disabled",
    });
    await queueDriveSync({ fileId: file.id });
    await queueDriveSyncFiles(file.id);
    await queueDriveSyncSubtree("/inert");
    await queueDriveDelete(file.id);
    await expect(revokeGoogleGrant(user.id)).resolves.toBeUndefined();
    expect(await db.job.count({ where: { type: "DRIVE_SYNC" } })).toBe(0);
  });
});
