import type { FileListEntry, FileMetaRecord } from "@/lib/api/types";

/**
 * A file record in the exact shape server actions return to components.
 * Used only as the return value of a mocked server action (the network
 * boundary in component tests).
 */
export function fileMeta(over: Partial<FileMetaRecord> = {}): FileMetaRecord {
  const now = new Date().toISOString();
  return {
    id: "f1",
    ownerId: "u-owner",
    displayName: "report.pdf",
    objectKey: "u-owner/f1",
    mimeType: "application/pdf",
    size: "2048",
    version: 1,
    contentUpdatedAt: now,
    contentUploadedById: null,
    scanStatus: null,
    scanSignature: null,
    scannedAt: null,
    scanEngine: null,
    visibility: "PRIVATE",
    folderPath: "/",
    guestAccess: false,
    isReadOnly: false,
    isMentionRestricted: false,
    hasPassword: false,
    permanentUrlToken: null,
    expiresAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

/** A row of `listFilesPage` / `listFilesGrouped` as file lists receive it. */
export function fileEntry(over: Partial<FileListEntry> = {}): FileListEntry {
  const now = new Date().toISOString();
  return {
    id: "f1",
    ownerId: "u-owner",
    displayName: "report.pdf",
    mimeType: "application/pdf",
    size: "2048",
    visibility: "PRIVATE",
    folderPath: "/",
    guestAccess: false,
    isReadOnly: false,
    isMentionRestricted: false,
    hasPassword: false,
    locked: false,
    canManage: true,
    version: 1,
    hasThumbnail: false,
    scanStatus: null,
    contentBlocked: null,
    createdAt: now,
    updatedAt: now,
    bucket: "today" as FileListEntry["bucket"],
    ...over,
  };
}
