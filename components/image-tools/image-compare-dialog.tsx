"use client";

import { useCallback, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/responsive-dialog";
import type { BatchItem, BatchResult } from "@/hooks/use-image-batch";

/** Shows what is transparent, in both themes. */
const CHECKERBOARD = {
  backgroundImage: "repeating-conic-gradient(var(--muted) 0% 25%, var(--background) 0% 50%)",
  backgroundSize: "20px 20px",
};

/** Shows a blob in an `<img>` and frees its URL when the image goes away. */
function useBlobImage(blob: Blob) {
  return useCallback(
    (image: HTMLImageElement) => {
      const url = URL.createObjectURL(blob);
      image.src = url;
      return () => URL.revokeObjectURL(url);
    },
    [blob],
  );
}

function Compare({ before, after, alt }: { before: Blob; after: Blob; alt: string }) {
  const beforeRef = useBlobImage(before);
  const afterRef = useBlobImage(after);
  const [position, setPosition] = useState(50);
  return (
    <div className="space-y-3">
      <div
        data-vaul-no-drag
        className="relative mx-auto w-fit overflow-hidden rounded-lg border has-focus-visible:ring-2 has-focus-visible:ring-ring"
        style={CHECKERBOARD}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- a local blob, which the image optimiser cannot read */}
        <img
          ref={afterRef}
          alt={`${alt}, after`}
          className="block max-h-[65dvh] max-w-full object-contain"
          style={{ clipPath: `inset(0 0 0 ${position}%)` }}
        />
        {/* eslint-disable-next-line @next/next/no-img-element -- a local blob, which the image optimiser cannot read */}
        <img
          ref={beforeRef}
          alt={`${alt}, before`}
          className="absolute inset-0 size-full object-contain"
          style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}
        />
        <div className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-primary" style={{ left: `${position}%` }} />
        <input
          type="range"
          min={0}
          max={100}
          value={position}
          onChange={(event) => setPosition(Number(event.target.value))}
          aria-label="Before and after position"
          className="absolute inset-0 size-full cursor-ew-resize opacity-0"
        />
      </div>
      <div className="flex justify-between text-xs text-muted-foreground">
        <span>Before</span>
        <span>After</span>
      </div>
    </div>
  );
}

export function ImageCompareDialog<R extends BatchResult>({
  item,
  onClose,
}: {
  item: BatchItem<R> | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={!!item?.result} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-4xl">
        <DialogHeader>
          <DialogTitle className="truncate pr-8 leading-normal">{item?.result?.name}</DialogTitle>
        </DialogHeader>
        {item?.result && (
          <Compare before={item.result.before ?? item.file} after={item.result.blob} alt={item.file.name} />
        )}
      </DialogContent>
    </Dialog>
  );
}
