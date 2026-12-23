"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { PickedFile } from "@/components/upload-dialog";
import { ImageToolError, type ImageKind } from "@/lib/image-tools/formats";
import { saveBlob, saveZip } from "@/lib/image-tools/save";
import { identifyImage } from "@/lib/image-tools/source";
import { newClientId } from "@/lib/upload-queue";

/** What both image tools produce per image. */
export interface BatchResult {
  blob: Blob;
  name: string;
  thumbnail: Blob;
  /** Stand-in for a source the page cannot show (HEIC, TIFF). */
  before: Blob | null;
  width: number;
  height: number;
}

export interface BatchItem<R extends BatchResult> {
  id: string;
  file: File;
  relativeDir: string;
  /** `null`: not a supported image, so it can only be removed. */
  kind: ImageKind | null;
  status: "ready" | "queued" | "running" | "done" | "error";
  /** What a running item is doing, in words. */
  progress: string | null;
  error: string | null;
  result: R | null;
  thumbnailUrl: string | null;
  /** The settings `result` was made with; other current settings make it outdated. */
  settingsKey: string | null;
  downloaded: boolean;
}

export interface ProcessContext {
  signal: AbortSignal;
  onStart: () => void;
  onProgress: (text: string) => void;
}

const MAX_ITEMS = 500;
const LEAVE_MESSAGE = "Your results are only in this tab. Leave without downloading them?";

export const isBusy = (item: { status: string }) => item.status === "queued" || item.status === "running";

/**
 * The list behind an image tool: adding, processing, cancelling, downloading.
 * Everything lives in this tab's memory and is gone when the page closes.
 */
export function useImageBatch<R extends BatchResult>() {
  const [items, setItems] = useState<BatchItem<R>[]>([]);
  const [zipping, setZipping] = useState(false);
  const controllers = useRef(new Map<string, AbortController>());
  const thumbnails = useRef(new Map<string, string>());

  const patch = useCallback((id: string, change: Partial<BatchItem<R>>) => {
    setItems((prev) => prev.map((item) => (item.id === id ? { ...item, ...change } : item)));
  }, []);

  const setThumbnail = useCallback((id: string, blob: Blob | null) => {
    const old = thumbnails.current.get(id);
    if (old) URL.revokeObjectURL(old);
    thumbnails.current.delete(id);
    if (!blob) return null;
    const url = URL.createObjectURL(blob);
    thumbnails.current.set(id, url);
    return url;
  }, []);

  useEffect(() => {
    const running = controllers.current;
    const urls = thumbnails.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      for (const url of urls.values()) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const room = MAX_ITEMS - items.length;
  const add = useCallback(async (picked: PickedFile[]) => {
    if (picked.length > room) toast.warning(`A batch holds up to ${MAX_ITEMS} images. The rest were not added.`);
    const added = await Promise.all(
      picked.slice(0, room).map(async ({ file, relativeDir }): Promise<BatchItem<R>> => {
        let kind: ImageKind | null = null;
        let error: string | null = null;
        try {
          kind = await identifyImage(file);
        } catch (cause) {
          error = cause instanceof ImageToolError ? cause.message : "This file could not be read.";
        }
        return {
          id: newClientId(),
          file,
          relativeDir,
          kind,
          status: kind ? "ready" : "error",
          progress: null,
          error,
          result: null,
          thumbnailUrl: null,
          settingsKey: null,
          downloaded: false,
        };
      }),
    );
    setItems((prev) => [...prev, ...added].slice(0, MAX_ITEMS));
  }, [room]);

  const cancel = useCallback((id: string) => controllers.current.get(id)?.abort(), []);

  const remove = useCallback(
    (id: string) => {
      cancel(id);
      setThumbnail(id, null);
      setItems((prev) => prev.filter((item) => item.id !== id));
    },
    [cancel, setThumbnail],
  );

  const cancelAll = useCallback(() => {
    for (const controller of [...controllers.current.values()]) controller.abort();
  }, []);

  const clear = useCallback(() => {
    cancelAll();
    for (const id of [...thumbnails.current.keys()]) setThumbnail(id, null);
    setItems([]);
  }, [cancelAll, setThumbnail]);

  /** Process the given items. Each settles on its own: one failure never stops the rest. */
  const run = useCallback(
    async (
      targets: { item: BatchItem<R>; settingsKey: string }[],
      process: (item: BatchItem<R>, context: ProcessContext) => Promise<R>,
    ) => {
      const queued = new Set(targets.map(({ item }) => item.id));
      setItems((prev) =>
        prev.map((item) => (queued.has(item.id) ? { ...item, status: "queued", error: null, progress: null } : item)),
      );
      await Promise.all(
        targets.map(async ({ item, settingsKey }) => {
          const { id } = item;
          const controller = new AbortController();
          controllers.current.set(id, controller);
          try {
            const result = await process(item, {
              signal: controller.signal,
              onStart: () => patch(id, { status: "running" }),
              onProgress: (progress) => patch(id, { progress }),
            });
            controller.signal.throwIfAborted();
            patch(id, {
              status: "done",
              progress: null,
              result,
              settingsKey,
              downloaded: false,
              thumbnailUrl: setThumbnail(id, result.thumbnail),
            });
          } catch (error) {
            if (controller.signal.aborted) {
              /** A cancelled re-run keeps the earlier result. */
              patch(id, { status: item.result ? "done" : "ready", progress: null });
              return;
            }
            if (!(error instanceof ImageToolError)) console.error("Image processing failed:", error);
            patch(id, {
              status: "error",
              progress: null,
              error:
                error instanceof ImageToolError
                  ? error.message
                  : "This image could not be processed. It may need more memory than this device has free.",
            });
          } finally {
            if (controllers.current.get(id) === controller) controllers.current.delete(id);
          }
        }),
      );
    },
    [patch, setThumbnail],
  );

  const download = useCallback(
    (item: BatchItem<R>) => {
      if (!item.result) return;
      saveBlob(item.result.blob, item.result.name);
      patch(item.id, { downloaded: true });
    },
    [patch],
  );

  const downloadAll = useCallback(async (finished: BatchItem<R>[], archiveName: string) => {
    const files = finished.flatMap(({ result, relativeDir }) =>
      result ? [{ blob: result.blob, name: result.name, relativeDir }] : [],
    );
    setZipping(true);
    try {
      await saveZip(files, archiveName);
      const saved = new Set(finished.map((item) => item.id));
      setItems((prev) => prev.map((item) => (saved.has(item.id) ? { ...item, downloaded: true } : item)));
    } catch (error) {
      console.error("ZIP failed:", error);
      toast.error("The ZIP could not be created. Download the images one by one instead.");
    } finally {
      setZipping(false);
    }
  }, []);

  const unsaved = useMemo(() => items.some((item) => isBusy(item) || (item.result && !item.downloaded)), [items]);
  useLeaveGuard(unsaved);

  return { items, zipping, add, cancel, cancelAll, remove, clear, run, download, downloadAll };
}

/** Ask before a reload, a closed tab or an in-app link throws results away. */
function useLeaveGuard(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    /** The App Router has no navigation blocker. Capturing on `window` runs before Next's link handler. */
    const onClick = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.target === "_blank" || link.hasAttribute("download")) return;
      if (link.pathname === location.pathname && link.origin === location.origin) return;
      if (confirm(LEAVE_MESSAGE)) {
        window.removeEventListener("beforeunload", onUnload);
      } else {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("click", onClick, true);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      window.removeEventListener("click", onClick, true);
    };
  }, [active]);
}
