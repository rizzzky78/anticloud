import type { FileMetaRecord } from "@/lib/file-meta";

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
