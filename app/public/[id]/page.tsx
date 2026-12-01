import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Download, ExternalLink, KeyRound, User } from "lucide-react";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { getCachedAccess } from "@/lib/permissions";
import { isFileLocked } from "@/lib/file-password";
import { formatBytes, formatDate } from "@/lib/format";
import { getFileIcon } from "@/components/file-list-types";
import { LockedFileCard } from "@/components/locked-file-card";
import { ImageViewer, VideoPlayer, AudioPlayer } from "@/components/file-media-viewer";
import { TextFilePreview } from "@/components/text-file-preview";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface PageProps {
  params: Promise<{ id: string }>;
}

/**
 * Read-only file viewer that works without a session. Access is resolved by
 * the central permission resolver (anonymous → PUBLIC files only), then the
 * optional access password. Unknown and forbidden files are both 404.
 */
export default async function PublicFilePage({ params }: PageProps) {
  const { id } = await params;
  const session = await getCurrentUser().catch(() => null);
  const user = session ? { id: session.user.id, role: session.user.role as Role } : null;

  const file = await db.file.findFirst({
    where: {
      id,
      deletedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    include: { owner: { select: { name: true } } },
  });
  if (!file) notFound();

  const level = await getCachedAccess(user, id);
  if (!level) notFound();

  const meta = {
    id: file.id,
    displayName: file.displayName,
    mimeType: file.mimeType,
    size: file.size.toString(),
  };

  const backLink = (
    <Link
      href="/public"
      className="mx-auto mb-4 flex w-full max-w-4xl items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" /> Public files
    </Link>
  );

  if (await isFileLocked(file, level)) {
    return (
      <>
        {backLink}
        <LockedFileCard file={meta} />
      </>
    );
  }

  const src = `/api/files/${file.id}`;
  const mime = file.mimeType;
  const isText =
    mime.startsWith("text/") || mime === "application/json" || mime === "application/javascript";
  const Icon = getFileIcon(mime);

  return (
    <>
      {backLink}
      <Card className="mx-auto w-full max-w-4xl">
        <CardHeader className="space-y-3">
          <div className="flex items-start gap-3">
            <div className="rounded-lg border bg-muted/60 p-3">
              <Icon className="size-6 text-muted-foreground" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <CardTitle className="break-words text-base leading-snug">
                {file.displayName}
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                {formatBytes(meta.size)} · {mime} · {formatDate(file.createdAt.toISOString())}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {file.owner && (
              <Badge variant="outline" className="gap-1 font-normal">
                <User className="size-3" /> {file.owner.name}
              </Badge>
            )}
            {file.accessPasswordHash && (
              <Badge variant="outline" className="gap-1 font-normal">
                <KeyRound className="size-3" /> Password protected
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex justify-center">
            {mime.startsWith("image/") && <ImageViewer src={src} alt={file.displayName} />}
            {mime.startsWith("video/") && <VideoPlayer src={src} alt={file.displayName} />}
            {mime.startsWith("audio/") && <AudioPlayer src={src} alt={file.displayName} />}
            {mime === "application/pdf" && (
              <iframe
                src={`${src}#toolbar=0`}
                className="h-[70vh] w-full rounded-lg border"
                title={file.displayName}
              />
            )}
            {isText && <TextFilePreview fileId={file.id} />}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button asChild className="flex-1">
              <a href={`${src}?download=1`}>
                <Download className="mr-2 size-4" /> Download
              </a>
            </Button>
            {session && (
              <Button asChild variant="outline" className="flex-1">
                <Link href={`/files/${file.id}`}>
                  <ExternalLink className="mr-2 size-4" /> Open in app
                </Link>
              </Button>
            )}
          </div>
        </CardContent>
      </Card>
    </>
  );
}
