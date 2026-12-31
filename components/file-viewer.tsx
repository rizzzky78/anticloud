"use client";

import { useCallback, useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, Download, ExternalLink, Info, Lock, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { FilePreview, canPreview } from "@/components/file-preview";
import { FileTypeIcon } from "@/components/file-thumbnail";
import { formatBytes } from "@/lib/format";

/** The fields the viewer needs from any listing's file entry. */
export interface ViewerFile {
  id: string;
  displayName: string;
  mimeType: string;
  /** Bytes; serialised BigInt string or number. */
  size: string | number;
  /** The viewer must still enter the file's password, on its detail page. */
  locked?: boolean;
  /** Withheld by the antivirus gate for this viewer (lib/scan.ts). */
  contentBlocked?: "INFECTED" | "SCAN_PENDING" | null;
}

/** Search param holding the id of the file open in the viewer. */
const PREVIEW_PARAM = "preview";

/**
 * Viewer state lives in the URL (`?preview=<id>`) via the native History API,
 * which Next.js syncs with `useSearchParams` without a server round trip:
 * refresh and shared URLs reopen the file, and browser Back closes it.
 */
export function usePreviewParam() {
  const searchParams = useSearchParams();
  const openId = searchParams.get(PREVIEW_PARAM);
  // True while the open viewer owns a history entry that Back should pop.
  const pushed = useRef(false);

  const write = useCallback((id: string | null, mode: "push" | "replace") => {
    const params = new URLSearchParams(window.location.search);
    if (id) params.set(PREVIEW_PARAM, id);
    else params.delete(PREVIEW_PARAM);
    const qs = params.toString();
    const url = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
    if (mode === "push") window.history.pushState(null, "", url);
    else window.history.replaceState(null, "", url);
  }, []);

  const open = useCallback(
    (id: string) => {
      const fresh = !new URLSearchParams(window.location.search).get(PREVIEW_PARAM);
      if (fresh) pushed.current = true;
      write(id, fresh ? "push" : "replace");
    },
    [write],
  );

  const navigate = useCallback((id: string) => write(id, "replace"), [write]);

  const close = useCallback(() => {
    if (pushed.current) {
      pushed.current = false;
      window.history.back();
    } else {
      write(null, "replace");
    }
  }, [write]);

  return { openId, open, navigate, close };
}

/**
 * Click handler for a file link that also has a viewer: a plain left click
 * opens the viewer, while Ctrl/Cmd/Shift/Alt and middle clicks keep the
 * link's native behaviour (new tab or window on its href).
 */
export function viewerLinkClick(onOpen?: () => void) {
  return (e: React.MouseEvent) => {
    if (!onOpen || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    onOpen();
  };
}

/** Keys from these elements belong to them (text entry, media seeking). */
const OWN_KEYS = "input, textarea, select, [contenteditable=''], [contenteditable='true'], media-controller";

interface FileViewerProps<F extends ViewerFile> {
  /** Files in display order; arrows move through them. */
  files: F[];
  openId: string | null;
  onNavigate: (id: string) => void;
  onClose: () => void;
  /** Viewer body for one file (rendered with `fill`, remounted per file). */
  renderContent: (file: F) => ReactNode;
  /** Header actions for one file (details, download…). */
  renderActions?: (file: F) => ReactNode;
  /** Called when the last loaded file is shown, to page more in. */
  onReachEnd?: () => void;
}

/**
 * Full-screen, slide-style viewer over a listing: previous/next buttons and
 * ←/→ keys move through the files without leaving the page.
 */
export function FileViewer<F extends ViewerFile>({
  files,
  openId,
  onNavigate,
  onClose,
  renderContent,
  renderActions,
  onReachEnd,
}: FileViewerProps<F>) {
  const index = openId ? files.findIndex((f) => f.id === openId) : -1;
  const file = index >= 0 ? files[index] : null;
  const prev = index > 0 ? files[index - 1] : null;
  const next = index >= 0 && index < files.length - 1 ? files[index + 1] : null;
  const atEnd = index >= 0 && index === files.length - 1;

  useEffect(() => {
    if (atEnd) onReachEnd?.();
  }, [atEnd, onReachEnd]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    if ((e.target as Element).closest?.(OWN_KEYS)) return;
    const target = e.key === "ArrowLeft" ? prev : e.key === "ArrowRight" ? next : null;
    if (!target) return;
    e.preventDefault();
    onNavigate(target.id);
  };

  return (
    <Dialog open={!!file} onOpenChange={(o) => !o && onClose()}>
      {file && (
        <DialogContent
          showCloseButton={false}
          onKeyDown={onKeyDown}
          className="flex h-[calc(100dvh-1rem)] max-w-[calc(100vw-1rem)] flex-col gap-3 p-3 sm:h-[calc(100dvh-4rem)] sm:max-w-[calc(100vw-4rem)] sm:p-4"
        >
          <div className="flex min-w-0 items-center gap-2">
            <div className="min-w-0 flex-1">
              <DialogTitle className="truncate text-base">{file.displayName}</DialogTitle>
              <DialogDescription className="truncate text-xs">
                {index + 1} of {files.length} · {formatBytes(String(file.size))} · {file.mimeType}
              </DialogDescription>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {renderActions?.(file)}
              <DialogClose asChild>
                <Button variant="ghost" size="icon-sm" aria-label="Close viewer">
                  <X />
                </Button>
              </DialogClose>
            </div>
          </div>

          <div className="relative min-h-0 flex-1">
            <div key={file.id} className="h-full min-h-0">
              {renderContent(file)}
            </div>
            <NavButton side="left" target={prev} onNavigate={onNavigate} />
            <NavButton side="right" target={next} onNavigate={onNavigate} />
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

function NavButton({
  side,
  target,
  onNavigate,
}: {
  side: "left" | "right";
  target: ViewerFile | null;
  onNavigate: (id: string) => void;
}) {
  if (!target) return null;
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  const label = `${side === "left" ? "Previous" : "Next"}: ${target.displayName}`;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="outline"
          size="icon"
          onClick={() => onNavigate(target.id)}
          aria-label={label}
          className={
            "absolute top-1/2 z-20 size-10 -translate-y-1/2 rounded-full bg-background/80 shadow-sm backdrop-blur-sm " +
            (side === "left" ? "left-2" : "right-2")
          }
        >
          <Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent className="max-w-64 truncate">{label}</TooltipContent>
    </Tooltip>
  );
}

/** Large type icon, a reason, and the actions that still work. */
export function ViewerFallback({
  file,
  title,
  hint,
  locked,
  children,
}: {
  file: ViewerFile;
  title: string;
  hint: string;
  locked?: boolean;
  children?: ReactNode;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 rounded-lg border bg-muted/30 p-6 text-center">
      <div className="relative">
        <FileTypeIcon mimeType={file.mimeType} displayName={file.displayName} className="[&>svg]:size-20" />
        {locked && <Lock className="absolute -top-1 -right-2 size-5 text-muted-foreground" />}
      </div>
      <div className="space-y-1">
        <p className="text-sm font-medium">{title}</p>
        <p className="max-w-sm text-xs text-muted-foreground">{hint}</p>
      </div>
      {children && <div className="flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  );
}

/**
 * Viewer for signed-in listings: in-app previews from `/api/files/[id]`, a
 * Details link to `/files/[id]` and a Download action. The public browser uses it too, with
 * details on `/public/[id]`.
 */
export function AppFileViewer({
  files,
  viewer,
  onReachEnd,
  publicView = false,
}: {
  files: ViewerFile[];
  /** The listing's `usePreviewParam()`, shared so open/close pair up in history. */
  viewer: ReturnType<typeof usePreviewParam>;
  onReachEnd?: () => void;
  /** Opened from the public browser, which needs no account. */
  publicView?: boolean;
}) {
  const { openId, navigate, close } = viewer;
  const detailHref = (id: string) => `${publicView ? "/public" : "/files"}/${id}`;

  return (
    <FileViewer
      files={files}
      openId={openId}
      onNavigate={navigate}
      onClose={close}
      onReachEnd={onReachEnd}
      renderActions={(f) => (
        <>
          {!f.locked && !f.contentBlocked && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" asChild>
                  <a href={`/api/files/${f.id}?download=1`} download={f.displayName} aria-label="Download">
                    <Download />
                  </a>
                </Button>
              </TooltipTrigger>
              <TooltipContent>Download</TooltipContent>
            </Tooltip>
          )}
          {/* The standalone viewer asks for a session. */}
          {!publicView && !f.locked && !f.contentBlocked && canPreview(f.mimeType, f.displayName, f.size) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="ghost" size="icon-sm" asChild>
                  <a href={`/view/${f.id}`} target="_blank" rel="noopener" aria-label="Open in new tab">
                    <ExternalLink />
                  </a>
                </Button>
              </TooltipTrigger>
              <TooltipContent>Open in new tab</TooltipContent>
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
      renderContent={(f) =>
        f.contentBlocked && publicView ? (
          /** Visitors learn that a file is withheld, not why. */
          <ViewerFallback
            file={f}
            locked
            title="Not available"
            hint="This file is not available for download right now."
          />
        ) : f.contentBlocked ? (
          <ViewerFallback
            file={f}
            locked
            title={
              f.contentBlocked === "INFECTED"
                ? "Blocked by the antivirus scanner"
                : "This file is being scanned for viruses"
            }
            hint={
              f.contentBlocked === "INFECTED"
                ? "The scanner flagged this file as malware, so it can't be previewed or downloaded."
                : "It can be previewed and downloaded once the scan finishes."
            }
          >
            <Button asChild size="sm">
              <Link href={detailHref(f.id)}>Open details</Link>
            </Button>
          </ViewerFallback>
        ) : f.locked ? (
          <ViewerFallback
            file={f}
            locked
            title="This file is password-protected"
            hint="Unlock it on its details page to preview or download it."
          >
            <Button asChild size="sm">
              <Link href={detailHref(f.id)}>Open details</Link>
            </Button>
          </ViewerFallback>
        ) : canPreview(f.mimeType, f.displayName, f.size) ? (
          <FilePreview fileId={f.id} name={f.displayName} mimeType={f.mimeType} size={f.size} fill expanded />
        ) : (
          <ViewerFallback
            file={f}
            title="No preview available"
            hint="This file type can't be shown in the browser. Download it or open its details."
          >
            <Button asChild size="sm">
              <a href={`/api/files/${f.id}?download=1`} download={f.displayName}>
                <Download /> Download
              </a>
            </Button>
            <Button asChild size="sm" variant="outline">
              <Link href={detailHref(f.id)}>Open details</Link>
            </Button>
          </ViewerFallback>
        )
      }
    />
  );
}
