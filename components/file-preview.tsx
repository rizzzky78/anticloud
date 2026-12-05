"use client";

import { ExternalLink, FileQuestion, FileWarning, Maximize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ImageViewer, VideoPlayer, AudioPlayer } from "@/components/file-media-viewer";
import { TextFilePreview } from "@/components/text-file-preview";
import { MarkdownPreview } from "@/components/markdown-preview";
import { DocxPreview, SheetPreview, SlidesPreview } from "@/components/office-preview";
import { PREVIEW_MAX_BYTES, previewKindFor } from "@/lib/preview-kind";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";

export interface FilePreviewProps {
  fileId: string;
  name: string;
  mimeType: string;
  size: number | string;
  /** Fill the parent's height (full-screen viewers). */
  fill?: boolean;
}

/** True when some in-app viewer can render this file. */
export function canPreview(mimeType: string, name: string, size: number | string): boolean {
  const kind = previewKindFor(mimeType, name);
  return !!kind && Number(size) <= PREVIEW_MAX_BYTES[kind];
}

function Unavailable({ icon: Icon, title, hint }: { icon: typeof FileQuestion; title: string; hint: string }) {
  return (
    <div className="flex flex-col items-center justify-center p-8 text-center text-muted-foreground">
      <Icon className="mb-3 size-16 text-muted-foreground/30" />
      <p className="text-sm font-medium">{title}</p>
      <p className="mt-1 text-xs">{hint}</p>
    </div>
  );
}

/**
 * Renders any supported file inside the app. Content always comes from the
 * same-origin `/api/files/[id]` endpoint, which re-checks access per request.
 */
export function FilePreview({ fileId, name, mimeType, size, fill }: FilePreviewProps) {
  const kind = previewKindFor(mimeType, name);
  const src = `/api/files/${fileId}`;

  if (!kind) {
    return (
      <Unavailable
        icon={FileQuestion}
        title="No preview available"
        hint="This file type can't be shown in the browser. Download it to open it."
      />
    );
  }
  if (Number(size) > PREVIEW_MAX_BYTES[kind]) {
    return (
      <Unavailable
        icon={FileWarning}
        title="File too large to preview"
        hint={`Previews of this type are limited to ${formatBytes(String(PREVIEW_MAX_BYTES[kind]))}. Download it to open it.`}
      />
    );
  }

  return (
    <div className={cn("flex w-full justify-center", fill && "h-full min-h-0")}>
      {kind === "image" && <ImageViewer src={src} alt={name} fill={fill} />}
      {kind === "video" && <VideoPlayer src={src} alt={name} fill={fill} />}
      {kind === "audio" && (
        <div className={cn("w-full", fill && "m-auto max-w-2xl")}>
          <AudioPlayer src={src} alt={name} />
        </div>
      )}
      {kind === "pdf" && (
        <iframe
          src={`${src}#toolbar=0`}
          className={cn(
            "w-full rounded-lg border bg-background shadow-xs",
            fill ? "h-full" : "h-[70dvh] min-h-80 sm:h-[600px]",
          )}
          title={`${name} preview`}
        />
      )}
      {kind === "text" && <TextFilePreview fileId={fileId} fill={fill} />}
      {kind === "markdown" && <MarkdownPreview src={src} fill={fill} />}
      {kind === "docx" && <DocxPreview src={src} fill={fill} />}
      {kind === "sheet" && <SheetPreview src={src} fill={fill} />}
      {kind === "slides" && <SlidesPreview src={src} fill={fill} />}
    </div>
  );
}

/**
 * "Expand" (full-screen dialog inside the app) and "Open in new tab" (the
 * standalone `/view/[id]` page) controls for a preview card header.
 */
export function FilePreviewActions(props: Omit<FilePreviewProps, "fill">) {
  return (
    <div className="flex items-center gap-1">
      <Dialog>
        <Tooltip>
          <TooltipTrigger asChild>
            <DialogTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Expand preview">
                <Maximize2 />
              </Button>
            </DialogTrigger>
          </TooltipTrigger>
          <TooltipContent>Expand</TooltipContent>
        </Tooltip>
        <DialogContent className="flex h-[calc(100dvh-1rem)] max-w-[calc(100vw-1rem)] flex-col gap-3 p-3 sm:h-[calc(100dvh-4rem)] sm:max-w-[calc(100vw-4rem)] sm:p-4">
          <DialogHeader className="min-w-0 pr-10">
            <DialogTitle className="truncate">{props.name}</DialogTitle>
            <DialogDescription className="sr-only">Full-size preview</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1">
            <FilePreview {...props} fill />
          </div>
        </DialogContent>
      </Dialog>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon-sm" asChild>
            <a href={`/view/${props.fileId}`} target="_blank" rel="noopener" aria-label="Open preview in new tab">
              <ExternalLink />
            </a>
          </Button>
        </TooltipTrigger>
        <TooltipContent>Open in new tab</TooltipContent>
      </Tooltip>
    </div>
  );
}
