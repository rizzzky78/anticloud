"use client";

import { useState } from "react";
import { TransformWrapper, TransformComponent } from "react-zoom-pan-pinch";
import {
  MediaController,
  MediaControlBar,
  MediaTimeRange,
  MediaTimeDisplay,
  MediaVolumeRange,
  MediaPlayButton,
  MediaSeekBackwardButton,
  MediaSeekForwardButton,
  MediaMuteButton,
  MediaFullscreenButton,
  MediaPlaybackRateButton,
} from "media-chrome/react";
import {
  AlertCircle,
  ZoomIn,
  ZoomOut,
  Maximize2,
  RotateCw,
  ImageOff,
  Music,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Theme tokens for the media-chrome players. media-chrome is styled through its
 * own CSS custom properties; we map them onto the app's design tokens so the
 * player matches light/dark mode without hardcoding colors.
 */
const mediaTheme = {
  "--media-primary-color": "var(--card-foreground)",
  "--media-secondary-color": "transparent",
  "--media-text-color": "var(--card-foreground)",
  "--media-icon-color": "var(--card-foreground)",
  "--media-control-background": "transparent",
  "--media-control-hover-background": "var(--accent)",
  "--media-control-padding": "6px",
  "--media-button-icon-height": "18px",
  "--media-range-bar-color": "var(--primary)",
  "--media-range-track-background": "color-mix(in oklch, var(--muted-foreground) 30%, transparent)",
  "--media-time-range-buffered-color": "color-mix(in oklch, var(--muted-foreground) 25%, transparent)",
  "--media-range-thumb-background": "var(--primary)",
  "--media-range-thumb-height": "12px",
  "--media-range-thumb-width": "12px",
  "--media-range-track-height": "4px",
  "--media-range-track-border-radius": "9999px",
  "--media-tooltip-background": "var(--popover)",
  "--media-menu-background": "var(--popover)",
  "--media-font-family": "var(--font-sans)",
  "--media-font-size": "12px",
} as React.CSSProperties;

/** The player's own background is black, which only suits video. */
const audioTheme = { ...mediaTheme, "--media-background-color": "transparent" } as React.CSSProperties;

/** Themed floating control surface shared by the video and audio players. */
const controlBarClass =
  "rounded-lg border bg-card/90 text-card-foreground shadow-sm backdrop-blur-sm [&>*]:rounded-md";

/** Playback state carried from the inline player into the expanded one (and back). */
export interface MediaHandoff {
  time: number;
  playing: boolean;
}

/** Attribute that tags players so the expand dialog can pause and sync them. */
const MEDIA_FILE_ATTR = "data-media-file";
const MEDIA_EXPANDED_ATTR = "data-media-expanded";

function players(fileId: string, expanded: boolean): HTMLMediaElement[] {
  const sel = `[${MEDIA_FILE_ATTR}="${CSS.escape(fileId)}"]`;
  return Array.from(
    document.querySelectorAll<HTMLMediaElement>(
      expanded ? `${sel}[${MEDIA_EXPANDED_ATTR}]` : `${sel}:not([${MEDIA_EXPANDED_ATTR}])`,
    ),
  );
}

/** Pause the inline player(s) of a file and return where they were. */
export function takeInlinePlayback(fileId: string): MediaHandoff | undefined {
  const list = players(fileId, false);
  if (!list.length) return undefined;
  const active = list.find((m) => !m.paused) ?? list[0];
  const handoff = { time: active.currentTime, playing: !active.paused };
  for (const m of list) m.pause();
  return handoff;
}

/** Copy the expanded player's position back to the inline player(s). */
export function returnInlinePlayback(fileId: string) {
  const expanded = players(fileId, true)[0];
  if (!expanded) return;
  const playing = !expanded.paused;
  expanded.pause();
  for (const m of players(fileId, false)) {
    m.currentTime = expanded.currentTime;
    if (playing) m.play().catch(() => {});
  }
}

interface MediaSrcProps {
  /** Stable streaming URL for the file binary (`/api/files/[id]`). */
  src: string;
  alt: string;
  /** Fill the parent's height (full-screen viewer) instead of a fixed height. */
  fill?: boolean;
}

interface PlayerProps extends MediaSrcProps {
  /** File id, used to hand playback between the inline and expanded players. */
  fileId?: string;
  /** Marks the player rendered inside the expand dialog. */
  expanded?: boolean;
  /** Resume from this position (and keep playing) once metadata loads. */
  handoff?: MediaHandoff;
}

function playerAttrs({ fileId, expanded, handoff }: PlayerProps) {
  return {
    [MEDIA_FILE_ATTR]: fileId,
    [MEDIA_EXPANDED_ATTR]: expanded ? "" : undefined,
    onLoadedMetadata: handoff
      ? (e: React.SyntheticEvent<HTMLMediaElement>) => {
          const m = e.currentTarget;
          m.currentTime = handoff.time;
          if (handoff.playing) m.play().catch(() => {});
        }
      : undefined,
  };
}

/**
 * Interactive image viewer with scroll/pinch zoom, drag-to-pan, and rotation.
 * Backed by react-zoom-pan-pinch.
 */
export function ImageViewer({ src, alt, fill }: MediaSrcProps) {
  const [rotation, setRotation] = useState(0);
  const [errored, setErrored] = useState(false);

  if (errored) {
    return (
      <div className="flex flex-col items-center justify-center text-center p-8 text-muted-foreground">
        <ImageOff className="size-12 text-muted-foreground/30 mb-3" />
        <p className="text-sm font-medium">Could not load image</p>
        <p className="text-xs mt-1">
          The file may be unavailable or corrupted.
        </p>
      </div>
    );
  }

  return (
    <TransformWrapper
      initialScale={1}
      minScale={0.5}
      maxScale={8}
      centerOnInit
      doubleClick={{ mode: "toggle", step: 0.7 }}
      wheel={{ step: 0.15 }}
    >
      {({ zoomIn, zoomOut, resetTransform }) => (
        <div className={cn("relative w-full overflow-hidden rounded-lg border bg-checkered", fill && "h-full")}>
          {/* Floating zoom/rotate controls */}
          <div className="absolute right-3 top-3 z-10 flex flex-col gap-1.5 rounded-lg border bg-background/80 p-1 shadow-xs backdrop-blur supports-[backdrop-filter]:bg-background/60">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              onClick={() => zoomIn()}
              aria-label="Zoom in"
            >
              <ZoomIn className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              onClick={() => zoomOut()}
              aria-label="Zoom out"
            >
              <ZoomOut className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              onClick={() => setRotation((r) => (r + 90) % 360)}
              aria-label="Rotate"
            >
              <RotateCw className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="size-8"
              onClick={() => {
                setRotation(0);
                resetTransform();
              }}
              aria-label="Reset view"
            >
              <Maximize2 className="size-4" />
            </Button>
          </div>

          <TransformComponent
            wrapperClass={cn("!w-full", fill ? "!h-full" : "!h-[60dvh] sm:!h-[500px]")}
            contentClass="!w-full !h-full flex items-center justify-center"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={src}
              alt={alt}
              onError={() => setErrored(true)}
              draggable={false}
              className={cn("max-w-full object-contain transition-transform duration-200 select-none", fill ? "max-h-full" : "max-h-[60dvh] sm:max-h-[500px]")}
              style={{ transform: `rotate(${rotation}deg)` }}
            />
          </TransformComponent>
        </div>
      )}
    </TransformWrapper>
  );
}

/** Shown in place of a player whose file the browser cannot load or decode. */
function MediaError({ kind }: { kind: "video" | "audio" }) {
  return (
    <div
      role="alert"
      className="flex w-full flex-col items-center justify-center gap-1 rounded-lg border bg-muted/20 px-4 py-10 text-center text-muted-foreground"
    >
      <AlertCircle className="mb-1 size-8" />
      <p className="text-sm font-medium">This {kind} cannot be played here</p>
      <p className="text-xs">The browser may not support its format. Download the file to play it.</p>
    </div>
  );
}

/** Full-featured video player (seek, volume, playback rate, fullscreen). */
export function VideoPlayer(props: PlayerProps) {
  const { src, alt, fill } = props;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === src) return <MediaError kind="video" />;
  return (
    <MediaController
      style={mediaTheme}
      className={cn("w-full overflow-hidden rounded-lg border bg-black shadow-xs", fill ? "h-full" : "aspect-video")}
    >
      <video
        slot="media"
        src={src}
        preload="metadata"
        playsInline
        aria-label={alt}
        className="h-full w-full"
        onError={() => setFailedSrc(src)}
        {...playerAttrs(props)}
      />
      <MediaControlBar className={cn("m-2 w-[calc(100%-1rem)]", controlBarClass)}>
        <MediaPlayButton />
        <MediaSeekBackwardButton seekOffset={10} />
        <MediaSeekForwardButton seekOffset={10} />
        <MediaTimeRange />
        <MediaTimeDisplay showDuration />
        <MediaMuteButton />
        <MediaVolumeRange />
        <MediaPlaybackRateButton />
        <MediaFullscreenButton />
      </MediaControlBar>
    </MediaController>
  );
}

/** Compact audio player with artwork-less header and full transport controls. */
export function AudioPlayer(props: PlayerProps) {
  const { src, alt } = props;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (failedSrc === src) return <MediaError kind="audio" />;
  return (
    <div className="w-full rounded-lg border bg-card overflow-hidden p-5 shadow-xs">
      <div className="mb-4 flex items-center gap-3">
        <div className="flex size-12 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Music className="size-6" />
        </div>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium" title={alt}>
            {alt}
          </p>
          <p className="text-xs text-muted-foreground">Audio file</p>
        </div>
      </div>
      <MediaController audio style={audioTheme} className="w-full">
        <audio slot="media" src={src} preload="metadata" aria-label={alt} onError={() => setFailedSrc(src)} {...playerAttrs(props)} />
        <MediaControlBar className={cn("w-full", controlBarClass, "bg-muted/60 shadow-none backdrop-blur-none")}>
          <MediaPlayButton />
          <MediaSeekBackwardButton seekOffset={10} />
          <MediaSeekForwardButton seekOffset={10} />
          <MediaTimeRange />
          <MediaTimeDisplay showDuration />
          <MediaMuteButton />
          <MediaVolumeRange />
          <MediaPlaybackRateButton />
        </MediaControlBar>
      </MediaController>
    </div>
  );
}
