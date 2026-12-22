"use client";

import { useCallback, useState } from "react";
import { Music, Play } from "lucide-react";
import { MimeIcon } from "@/components/file-list-types";
import { fileExtension } from "@/lib/preview-kind";
import { cn } from "@/lib/utils";

/** Short upper-case extension ("PPTX"), or "" for extension-less/odd names. */
export function displayExtension(name: string): string {
  if (name.lastIndexOf(".") <= 0) return "";
  const ext = fileExtension(name);
  return ext.length <= 6 ? ext.toUpperCase() : "";
}

/**
 * Large type icon with the file extension underneath, for files that have no
 * visual preview, so e.g. a .pptx and a .docx are told apart at a glance.
 */
export function FileTypeIcon({
  mimeType,
  displayName,
  className,
}: {
  mimeType: string;
  displayName: string;
  className?: string;
}) {
  const ext = displayExtension(displayName);
  return (
    <div className={cn("flex flex-col items-center gap-2", className)}>
      <MimeIcon mimeType={mimeType} className="size-12 shrink-0 text-muted-foreground" />
      {ext && (
        <span className="rounded-md bg-primary/10 px-1.5 py-0.5 text-[11px] leading-none font-semibold tracking-wide text-primary">
          {ext}
        </span>
      )}
    </div>
  );
}

interface FileThumbnailProps {
  fileId: string;
  mimeType: string;
  displayName: string;
  /** "grid" → large cover thumbnail; "list" → small square chip. */
  variant: "grid" | "list";
  /** A worker-rendered WebP preview exists for the current content (plan/phase-26). */
  hasThumbnail?: boolean;
  /** Current content version, appended so the browser cache misses after a replace. */
  version?: number;
}

/**
 * Inline preview for image/video rows, backed by the Range-aware streaming
 * handler at `/api/files/[id]`.
 *
 * Performance notes — everything flows through the existing handler:
 *  - `?preview=1` tells the handler to skip audit logging (thumbnails would
 *    otherwise flood the trail with one `file.download` per visible row) and
 *    to send a cacheable `Cache-Control`, so scrolling/back-nav reuses bytes.
 *  - `loading="lazy"` defers off-screen images until they enter the viewport.
 *  - Videos use `preload="metadata"` + the `#t=0.1` media fragment so the
 *    browser fetches only enough (via Range) to decode the first frame for a
 *    poster, never the whole file.
 *
 * With `hasThumbnail`, any file type shows its rendered preview first; if that
 * fails to load, the component falls through to the behavior below unchanged.
 *
 * Falls back to the mime-type icon for non-media files or on load failure.
 */
export function FileThumbnail({
  fileId,
  mimeType,
  displayName,
  variant,
  hasThumbnail = false,
  version,
}: FileThumbnailProps) {
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);
  const [previewLoaded, setPreviewLoaded] = useState(false);
  const [previewErrored, setPreviewErrored] = useState(false);

  const isImage = mimeType.startsWith("image/");
  const isVideo = mimeType.startsWith("video/");
  const showMedia = (isImage || isVideo) && !errored;

  const src = `/api/files/${fileId}?preview=1`;

  // A server-rendered <img> can finish loading (or fail) before React
  // hydrates and attaches onLoad/onError, so those events are missed and the
  // thumbnail would stay invisible. Read the element's state on mount instead.
  const imgRef = useCallback((img: HTMLImageElement | null) => {
    if (!img?.complete) return;
    if (img.naturalWidth > 0) setLoaded(true);
    else setErrored(true);
  }, []);

  /** Same hydration guard as `imgRef`, for the rendered preview. */
  const previewRef = useCallback((img: HTMLImageElement | null) => {
    if (!img?.complete) return;
    if (img.naturalWidth > 0) setPreviewLoaded(true);
    else setPreviewErrored(true);
  }, []);

  if (hasThumbnail && !previewErrored) {
    const isAudio = mimeType.startsWith("audio/");
    const isPage = !isImage && !isVideo && !isAudio;
    const previewSrc = version != null ? `${src}&v=${version}` : src;
    const isGrid = variant === "grid";
    const preview = (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        ref={previewRef}
        src={previewSrc}
        alt={displayName}
        loading="lazy"
        decoding="async"
        onLoad={() => setPreviewLoaded(true)}
        onError={() => setPreviewErrored(true)}
        className={cn(
          "absolute inset-0 h-full w-full object-cover transition-opacity duration-300",
          isPage && "object-top",
          previewLoaded ? "opacity-100" : "opacity-0",
        )}
      />
    );
    const overlay = previewLoaded && (
      <>
        {isVideo && (
          <div className={cn("absolute inset-0 flex items-center justify-center", isGrid ? "bg-black/10" : "bg-black/15")}>
            {isGrid ? (
              <div className="flex size-10 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm">
                <Play className="size-5 fill-current" />
              </div>
            ) : (
              <Play className="size-3.5 fill-white text-white" />
            )}
          </div>
        )}
        {isAudio && (
          <div
            className={cn(
              "absolute flex items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm",
              isGrid ? "right-2 bottom-2 size-7" : "right-0.5 bottom-0.5 size-4",
            )}
          >
            <Music className={isGrid ? "size-3.5" : "size-2.5"} />
          </div>
        )}
      </>
    );

    if (isGrid) {
      return (
        <div className="flex-1 min-h-[110px] bg-muted/20 flex items-center justify-center border-b border-border relative overflow-hidden">
          {preview}
          {!previewLoaded && <MimeIcon mimeType={mimeType} className="size-12 text-muted-foreground shrink-0" />}
          {overlay}
        </div>
      );
    }
    return (
      <div className="relative size-9 shrink-0 overflow-hidden rounded bg-muted/80">
        {preview}
        {overlay}
      </div>
    );
  }

  const media = isImage ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={imgRef}
      src={src}
      alt={displayName}
      loading="lazy"
      decoding="async"
      onLoad={() => setLoaded(true)}
      onError={() => setErrored(true)}
      className={cn(
        "absolute inset-0 h-full w-full object-cover transition-opacity duration-300",
        loaded ? "opacity-100" : "opacity-0",
      )}
    />
  ) : (
    <video
      src={`${src}#t=0.1`}
      preload="metadata"
      muted
      playsInline
      onLoadedData={() => setLoaded(true)}
      onError={() => setErrored(true)}
      className={cn(
        "absolute inset-0 h-full w-full object-cover transition-opacity duration-300",
        loaded ? "opacity-100" : "opacity-0",
      )}
    />
  );

  if (variant === "grid") {
    return (
      <div className="flex-1 min-h-[110px] bg-muted/20 flex items-center justify-center border-b border-border relative overflow-hidden">
        {showMedia ? (
          <>
            {media}
            {/* Icon stands in until the media paints */}
            {!loaded && (
              <MimeIcon mimeType={mimeType} className="size-12 text-muted-foreground shrink-0" />
            )}
            {isVideo && loaded && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/10">
                <div className="flex size-10 items-center justify-center rounded-full bg-black/55 text-white backdrop-blur-sm">
                  <Play className="size-5 fill-current" />
                </div>
              </div>
            )}
          </>
        ) : (
          <FileTypeIcon mimeType={mimeType} displayName={displayName} />
        )}
      </div>
    );
  }

  // list variant — small square chip in place of the mime icon
  if (showMedia) {
    return (
      <div className="relative size-9 shrink-0 overflow-hidden rounded bg-muted/80">
        {media}
        {isVideo && loaded && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/15">
            <Play className="size-3.5 fill-white text-white" />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="p-2 rounded bg-muted/80 text-muted-foreground group-hover:bg-background group-hover:text-primary transition-colors">
      <MimeIcon mimeType={mimeType} className="size-4 shrink-0" />
    </div>
  );
}
