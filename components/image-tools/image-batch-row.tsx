"use client";

import { AlertCircleIcon, DownloadIcon, EyeIcon, ImageIcon, Loader2Icon, RotateCwIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { isBusy, type BatchItem, type BatchResult } from "@/hooks/use-image-batch";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";

interface ImageBatchRowProps<R extends BatchResult> {
  item: BatchItem<R>;
  /** The settings changed since this result was made. */
  outdated: boolean;
  onRun: () => void;
  onCancel: () => void;
  onRemove: () => void;
  onDownload: () => void;
  onCompare: () => void;
  /** Outcome text of a finished image. */
  summary?: React.ReactNode;
  /** Per-image settings. */
  children?: React.ReactNode;
}

export function ImageBatchRow<R extends BatchResult>({
  item,
  outdated,
  onRun,
  onCancel,
  onRemove,
  onDownload,
  onCompare,
  summary,
  children,
}: ImageBatchRowProps<R>) {
  const { file, status, result } = item;
  const busy = isBusy(item);
  const path = item.relativeDir ? `${item.relativeDir}/${file.name}` : file.name;
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5 [contain-intrinsic-size:auto_4rem] [content-visibility:auto] sm:px-4">
      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted text-muted-foreground">
        {item.thumbnailUrl ? (
          // eslint-disable-next-line @next/next/no-img-element -- object URL of a local result
          <img src={item.thumbnailUrl} alt="" className="size-full object-contain" />
        ) : (
          <ImageIcon className="size-5" />
        )}
      </div>

      <div className="min-w-0 flex-1 basis-48">
        <p className="truncate text-sm font-medium" title={path}>
          {path}
        </p>
        <p
          className={cn("text-xs text-muted-foreground", status === "error" && "text-destructive")}
          role={status === "error" ? "alert" : undefined}
        >
          {status === "error" ? (
            <span className="flex items-start gap-1">
              <AlertCircleIcon className="mt-px size-3.5 shrink-0" /> {item.error}
            </span>
          ) : busy ? (
            <span className="flex items-center gap-1.5">
              {status === "running" && <Loader2Icon className="size-3.5 animate-spin" />}
              {status === "queued" ? "Waiting" : (item.progress ?? "Processing")}
            </span>
          ) : result ? (
            summary
          ) : (
            formatBytes(String(file.size))
          )}
        </p>
      </div>

      {outdated && !busy && <Badge variant="outline">Settings changed</Badge>}
      {children}

      <div className="ml-auto flex shrink-0 items-center gap-1">
        {result && !busy && (
          <>
            <Button variant="ghost" size="icon" className="size-9" onClick={onCompare} aria-label={`Compare ${file.name}`} title="Compare">
              <EyeIcon className="size-4" />
            </Button>
            <Button variant="ghost" size="icon" className="size-9" onClick={onDownload} aria-label={`Download ${result.name}`} title="Download">
              <DownloadIcon className="size-4" />
            </Button>
          </>
        )}
        {item.kind && !busy && (status === "error" || outdated) && (
          <Button variant="ghost" size="icon" className="size-9" onClick={onRun} aria-label={`Process ${file.name} again`} title="Process again">
            <RotateCwIcon className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="size-9"
          onClick={busy ? onCancel : onRemove}
          aria-label={`${busy ? "Cancel" : "Remove"} ${file.name}`}
          title={busy ? "Cancel" : "Remove"}
        >
          <XIcon className="size-4" />
        </Button>
      </div>
    </li>
  );
}
