import { notFound, redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { present, toScanBlock } from "@/lib/api/types";
import { AppError } from "@/lib/result";
import { FileDetailClient } from "@/components/file-detail-client";
import { LockedFileCard } from "@/components/locked-file-card";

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
    role: session.user.role as string,
    email: session.user.email as string,
    name: session.user.name as string,
  };

  /**
   * One call: metadata (superadmins also see soft-deleted files), access level, lock state
   * (the unlock cookie travels with the forwarded request) and every related detail. Rust
   * answers 404 both for a missing file and for one the caller cannot read, so existence
   * never leaks. Storage internals are already stripped: `objectKey` is empty and the
   * permanent-URL token is only present for users who can manage the file.
   */
  const detail = await call(api.GET("/api/v1/files/{id}", { params: { path: { id } } })).catch(
    (error: unknown) => {
      if (error instanceof AppError && error.code === "NOT_FOUND") notFound();
      throw error;
    },
  );

  // Password-protected: everyone below manage level unlocks first.
  if (detail.locked) {
    return <LockedFileCard file={detail.file} />;
  }
  const file = present(detail.file);

  return (
    <FileDetailClient
      file={file}
      ownerName={detail.ownerName}
      user={user}
      folderPaths={detail.folderPaths}
      initialTags={detail.tags}
      initialMentions={detail.mentions.map(present)}
      permissionLevel={detail.permissionLevel}
      initialDerivatives={detail.derivatives}
      initialParentFile={detail.parentFile ?? null}
      initialStarred={detail.starred}
      scanBlocked={toScanBlock(detail.scanBlocked)}
    />
  );
}
