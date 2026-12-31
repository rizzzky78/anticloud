import { Clock, Download, Eye, ShieldAlert, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ArchivePreview } from "@/components/archive-preview";
import { MimeIcon } from "@/components/file-list-types";
import { ImageViewer, VideoPlayer, AudioPlayer } from "@/components/file-media-viewer";
import { LocalDate } from "@/components/relative-date";
import { formatBytes } from "@/lib/format";
import { canOpenArchive } from "@/lib/preview-kind";
import type { components } from "@/lib/api/schema";

interface SharedFileViewProps {
  file: Pick<components["schemas"]["PublicFile"], "displayName" | "mimeType" | "size" | "blocked" | "previewKind">;
  /** `/api/s/<token>` (plus `?file=<id>` inside a folder link). */
  contentUrl: string;
  allowDownload: boolean;
  sharedBy: string | null;
  /** ISO timestamp. */
  expiresAt: string | null;
  downloadsLeft: number | null;
}

function withParam(url: string, param: string) {
  return `${url}${url.includes("?") ? "&" : "?"}${param}`;
}

/** One shared file: inline preview when the browser can show it, plus download. */
export function SharedFileView({
  file,
  contentUrl,
  allowDownload,
  sharedBy,
  expiresAt,
  downloadsLeft,
}: SharedFileViewProps) {
  /**
   * Visitors are anonymous, so pending, failed and infected content are all
   * withheld under one neutral notice: no signature, no reason. Rust computes the
   * gate for an anonymous viewer and leaves `previewKind` empty when it blocks.
   */
  const blocked = file.blocked;
  const kind = blocked ? null : (file.previewKind ?? null);
  const src = withParam(contentUrl, "preview=1");
  /** The owner allows downloads, but the link's limit is spent. */
  const usedUp = allowDownload && downloadsLeft !== null && downloadsLeft <= 0;
  const canDownload = allowDownload && !usedUp;
  /** Opening an archive hands over the whole file, so it needs, and counts as, a download. */
  const isArchive =
    !blocked && !kind && canDownload && canOpenArchive(file.mimeType, file.displayName, file.size);

  return (
    <Card className="w-full max-w-3xl">
      <CardHeader className="space-y-3">
        <div className="flex items-start gap-3">
          <div className="rounded-lg border bg-muted/60 p-3">
            <MimeIcon mimeType={file.mimeType} className="size-6 text-muted-foreground" />
          </div>
          <div className="min-w-0 space-y-1">
            <CardTitle className="break-words text-base leading-snug">{file.displayName}</CardTitle>
            <p className="text-xs text-muted-foreground">
              {formatBytes(file.size)} · {file.mimeType}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          {sharedBy && (
            <Badge variant="outline" className="gap-1 font-normal">
              <User className="size-3" /> Shared by {sharedBy}
            </Badge>
          )}
          {expiresAt && (
            <Badge variant="outline" className="gap-1 font-normal">
              <Clock className="size-3" /> Expires <LocalDate iso={expiresAt} />
            </Badge>
          )}
          {!allowDownload && (
            <Badge variant="outline" className="gap-1 font-normal">
              <Eye className="size-3" /> View only
            </Badge>
          )}
          {allowDownload && downloadsLeft !== null && (
            <Badge variant="outline" className="font-normal">
              {downloadsLeft} download{downloadsLeft === 1 ? "" : "s"} left
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {kind && (
          <div className="flex justify-center">
            {kind === "image" && <ImageViewer src={src} alt={file.displayName} />}
            {kind === "video" && <VideoPlayer src={src} alt={file.displayName} />}
            {kind === "audio" && <AudioPlayer src={src} alt={file.displayName} />}
            {(kind === "pdf" || kind === "text") && (
              <iframe
                src={kind === "pdf" && !canDownload ? `${src}#toolbar=0` : src}
                className="h-[70dvh] min-h-80 w-full rounded-lg border bg-background"
                title={file.displayName}
                sandbox={kind === "text" ? "" : undefined}
              />
            )}
          </div>
        )}
        {isArchive && (
          <ArchivePreview src={contentUrl} name={file.displayName} size={file.size} countsAsDownload />
        )}
        {blocked && (
          <p className="flex items-center justify-center gap-2 rounded-lg border bg-muted/40 p-4 text-center text-sm text-muted-foreground">
            <ShieldAlert className="size-4 shrink-0" /> This file is not available for download right now.
          </p>
        )}
        {!blocked && !canDownload && (usedUp || !kind) && (
          <p className="rounded-lg border bg-muted/40 p-4 text-center text-sm text-muted-foreground">
            {!kind && "This file type cannot be previewed. "}
            {usedUp
              ? "The downloads of this link have been used up."
              : "The owner has turned off downloads."}
          </p>
        )}
        {!blocked && canDownload && (
          <Button asChild className="w-full">
            <a href={contentUrl} rel="nofollow">
              <Download className="mr-2 size-4" /> Download
            </a>
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
