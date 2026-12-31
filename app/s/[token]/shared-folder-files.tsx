"use client";

import Link from "next/link";
import { Download, Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ArchivePreview } from "@/components/archive-preview";
import { MimeIcon } from "@/components/file-list-types";
import { AudioPlayer, ImageViewer, VideoPlayer } from "@/components/file-media-viewer";
import { FileViewer, ViewerFallback, usePreviewParam, viewerLinkClick } from "@/components/file-viewer";
import { LocalDate } from "@/components/relative-date";
import { formatBytes } from "@/lib/format";
import { canOpenArchive } from "@/lib/preview-kind";

export interface SharedFolderFile {
  id: string;
  displayName: string;
  mimeType: string;
  /** Serialised BigInt. */
  size: string;
  /** ISO timestamp. */
  updatedAt: string;
  /** Inline preview the share endpoint allows for this type (`image`, `video`, `audio`, `pdf` or `text`), if any. */
  kind: string | null;
  /** The antivirus gate withholds the content. */
  blocked: boolean;
}

interface SharedFolderFilesProps {
  token: string;
  files: SharedFolderFile[];
  /** Downloads allowed and not exhausted. */
  canDownload: boolean;
  /** Downloads are allowed, but the link's limit is spent. */
  usedUp: boolean;
}

/**
 * File rows of a FOLDER share link plus the slide viewer over them. Previews
 * use the uncounted `?preview=1` share endpoint; downloads stay counted, and so does opening an
 * archive, which hands over the whole file.
 */
export function SharedFolderFiles({ token, files, canDownload, usedUp }: SharedFolderFilesProps) {
  const viewer = usePreviewParam();
  const contentUrl = (id: string) => `/api/s/${token}?file=${encodeURIComponent(id)}`;
  const detailHref = (id: string) => `/s/${token}?file=${encodeURIComponent(id)}`;

  return (
    <>
      {files.map((file) => {
        return (
          <li key={file.id} className="flex min-h-11 items-center gap-3 px-3 py-2 text-sm">
            <Link
              href={detailHref(file.id)}
              onClick={viewerLinkClick(() => viewer.open(file.id))}
              className="flex min-w-0 flex-1 items-center gap-3 hover:underline"
            >
              <MimeIcon mimeType={file.mimeType} className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate">{file.displayName}</span>
            </Link>
            <span className="hidden whitespace-nowrap text-xs text-muted-foreground sm:inline">
              {formatBytes(file.size)}
            </span>
            <span className="hidden whitespace-nowrap text-xs text-muted-foreground md:inline">
              <LocalDate iso={file.updatedAt} />
            </span>
            {canDownload && !file.blocked && (
              <Button asChild variant="ghost" size="icon" className="size-9 shrink-0">
                <a href={contentUrl(file.id)} rel="nofollow" aria-label={`Download ${file.displayName}`}>
                  <Download className="size-4" />
                </a>
              </Button>
            )}
          </li>
        );
      })}

      <FileViewer
        files={files}
        openId={viewer.openId}
        onNavigate={viewer.navigate}
        onClose={viewer.close}
        renderActions={(f) => (
          <>
            {canDownload && !f.blocked && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button variant="ghost" size="icon-sm" asChild>
                    <a href={contentUrl(f.id)} rel="nofollow" aria-label="Download">
                      <Download />
                    </a>
                  </Button>
                </TooltipTrigger>
                <TooltipContent>Download</TooltipContent>
              </Tooltip>
            )}
            <Button variant="outline" size="sm" asChild>
              <Link href={detailHref(f.id)}>
                <Info />
                <span className="hidden sm:inline">Details</span>
              </Link>
            </Button>
          </>
        )}
        renderContent={(f) => {
          if (f.blocked) {
            return (
              <ViewerFallback
                file={f}
                locked
                title="Not available"
                hint="This file is not available for download right now."
              />
            );
          }
          const src = `${contentUrl(f.id)}&preview=1`;
          switch (f.kind) {
            case "image":
              return <ImageViewer src={src} alt={f.displayName} fill />;
            case "video":
              return <VideoPlayer src={src} alt={f.displayName} fill />;
            case "audio":
              return (
                <div className="flex h-full items-center">
                  <div className="m-auto w-full max-w-2xl">
                    <AudioPlayer src={src} alt={f.displayName} />
                  </div>
                </div>
              );
            case "pdf":
            case "text":
              return (
                <iframe
                  src={f.kind === "pdf" && !canDownload ? `${src}#toolbar=0` : src}
                  className="h-full w-full rounded-lg border bg-background"
                  title={f.displayName}
                  sandbox={f.kind === "text" ? "" : undefined}
                />
              );
            default:
              if (canDownload && canOpenArchive(f.mimeType, f.displayName, f.size)) {
                return (
                  <ArchivePreview
                    src={contentUrl(f.id)}
                    name={f.displayName}
                    size={f.size}
                    fill
                    countsAsDownload
                  />
                );
              }
              return (
                <ViewerFallback
                  file={f}
                  title="No preview available"
                  hint={
                    canDownload
                      ? "This file type can't be shown in the browser. Download it to open it."
                      : `This file type can't be shown in the browser, and downloads are ${usedUp ? "used up" : "turned off"}.`
                  }
                >
                  {canDownload && (
                    <Button asChild size="sm">
                      <a href={contentUrl(f.id)} rel="nofollow">
                        <Download /> Download
                      </a>
                    </Button>
                  )}
                </ViewerFallback>
              );
          }
        }}
      />
    </>
  );
}
