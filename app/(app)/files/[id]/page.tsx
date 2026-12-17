import { notFound, redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { getFileMeta } from "@/lib/file-meta";
import { getCachedAccess, hasMinimumLevel } from "@/lib/permissions";
import { db } from "@/lib/db";
import { listUserFolderPaths } from "@/lib/file-list";
import { FileDetailClient } from "@/components/file-detail-client";
import { LockedFileCard } from "@/components/locked-file-card";
import { isFileLocked } from "@/lib/file-password";
import { scanBlock } from "@/lib/scan";

interface PageProps {
  params: Promise<{
    id: string;
  }>;
}

export default async function FileDetailPage({ params }: PageProps) {
  const session = await getCurrentUser();
  const { id } = await params;
  // Visitors without a session get the public viewer (PUBLIC files only).
  if (!session) {
    redirect(`/public/${encodeURIComponent(id)}`);
  }

  const user = {
    id: session.user.id,
    role: session.user.role as any,
    email: session.user.email as string,
    name: session.user.name as string,
  };

  // 1. Metadata, access level and lock state are independent: fetch together.
  //    The lock is read from the DB, not the metadata cache, so a just-set
  //    password applies at once. A missing file makes the resolver throw.
  const [meta, level, lock] = await Promise.all([
    getFileMeta(id),
    getCachedAccess(user, id).catch(() => null),
    db.file.findUnique({
      where: { id },
      select: { id: true, accessPasswordHash: true },
    }),
  ]);
  let file = meta;

  // Superadmin bypass for soft-deleted files
  if (!file && user.role === "SUPERADMIN") {
    const rawFile = await db.file.findUnique({
      where: { id },
    });
    if (rawFile) {
      file = {
        id: rawFile.id,
        ownerId: rawFile.ownerId,
        displayName: rawFile.displayName,
        objectKey: rawFile.objectKey,
        mimeType: rawFile.mimeType,
        size: rawFile.size.toString(),
        version: rawFile.version,
        contentUpdatedAt: rawFile.contentUpdatedAt.toISOString(),
        contentUploadedById: rawFile.contentUploadedById,
        scanStatus: rawFile.scanStatus,
        scanSignature: rawFile.scanSignature,
        scannedAt: rawFile.scannedAt?.toISOString() ?? null,
        scanEngine: rawFile.scanEngine,
        visibility: rawFile.visibility,
        folderPath: rawFile.folderPath,
        guestAccess: rawFile.guestAccess,
        isReadOnly: rawFile.isReadOnly,
        isMentionRestricted: rawFile.isMentionRestricted,
        hasPassword: !!rawFile.accessPasswordHash,
        permanentUrlToken: rawFile.permanentUrlToken,
        expiresAt: rawFile.expiresAt?.toISOString() ?? null,
        deletedAt: rawFile.deletedAt?.toISOString() ?? null,
        createdAt: rawFile.createdAt.toISOString(),
        updatedAt: rawFile.updatedAt.toISOString(),
      };
    }
  }

  if (!file) {
    notFound();
  }

  // 2. Gate access - permissions check
  if (!level) {
    notFound(); // Prevent existence leaks
  }

  // Password-protected: everyone below manage level unlocks first.
  if (lock && (await isFileLocked(lock, level))) {
    return <LockedFileCard file={file} />;
  }

  // Never ship storage internals to the browser; the permanent-URL token is a
  // capability and is only exposed to users who can manage the file.
  const clientFile = {
    ...file,
    objectKey: "",
    permanentUrlToken: hasMinimumLevel(level, "ADMIN") ? file.permanentUrlToken : null,
  };

  // 3. Fetch related details concurrently
  const [tags, mentions, folderPaths, ownerRecord, star] = await Promise.all([
    db.fileTag.findMany({
      where: { fileId: id },
      include: { tag: true },
    }),
    db.fileMention.findMany({
      where: { fileId: id },
      include: {
        mentionedUser: {
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            username: true,
          },
        },
      },
    }),
    listUserFolderPaths(user),
    file.ownerId
      ? db.user.findUnique({
          where: { id: file.ownerId },
          select: { name: true },
        })
      : null,
    db.fileStar.findUnique({
      where: { userId_fileId: { userId: user.id, fileId: id } },
      select: { fileId: true },
    }),
  ]);

  const ownerName = ownerRecord?.name ?? "Unowned";

  /** Antivirus gate for this viewer: the same rule the download routes enforce. */
  const blocked = scanBlock(
    { scanStatus: file.scanStatus ?? null, uploaderId: file.contentUploadedById ?? file.ownerId },
    user.id,
  );
  
  const mappedMentions = mentions.map((m) => ({
    id: m.mentionedUser.id,
    name: m.mentionedUser.name,
    email: m.mentionedUser.email,
    image: m.mentionedUser.image,
    username: m.mentionedUser.username,
  }));

  const mappedTags = tags.map((t) => t.tag.value);

  // Fetch derivatives and parent file
  const fileRecord = await db.file.findUnique({
    where: { id },
    select: { derivedFromId: true },
  });
  const derivedFromId = fileRecord?.derivedFromId ?? null;

  const [derivatives, parentFile] = await Promise.all([
    db.file.findMany({
      where: { derivedFromId: id, deletedAt: null },
      select: {
        id: true,
        displayName: true,
        size: true,
        mimeType: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    }),
    derivedFromId
      ? db.file.findUnique({
          where: { id: derivedFromId },
          select: {
            id: true,
            displayName: true,
            size: true,
            mimeType: true,
            createdAt: true,
          },
        })
      : null,
  ]);

  const serializedDerivatives = derivatives.map(d => ({
    id: d.id,
    displayName: d.displayName,
    size: d.size.toString(),
    mimeType: d.mimeType,
    createdAt: d.createdAt.toISOString(),
  }));

  const serializedParentFile = parentFile ? {
    id: parentFile.id,
    displayName: parentFile.displayName,
    size: parentFile.size.toString(),
    mimeType: parentFile.mimeType,
    createdAt: parentFile.createdAt.toISOString(),
  } : null;

  return (
    <FileDetailClient
      file={clientFile}
      ownerName={ownerName}
      user={user}
      folderPaths={folderPaths}
      initialTags={mappedTags}
      initialMentions={mappedMentions}
      permissionLevel={level}
      initialDerivatives={serializedDerivatives}
      initialParentFile={serializedParentFile}
      initialStarred={!!star}
      scanBlocked={blocked}
    />
  );
}
