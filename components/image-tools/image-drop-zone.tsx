"use client";

import { useEffect, useRef, useState } from "react";
import { FolderOpenIcon, ImagePlusIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { fromFileList, readDroppedFiles, type PickedFile } from "@/components/upload-dialog";
import { IMAGE_ACCEPT } from "@/lib/image-tools/formats";
import { cn } from "@/lib/utils";

/** Takes images by drop (files or folders), picker, folder picker and paste. */
export function ImageDropZone({ onFiles, compact }: { onFiles: (files: PickedFile[]) => void; compact: boolean }) {
  const filesRef = useRef<HTMLInputElement>(null);
  const folderRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const files = event.clipboardData?.files;
      if (!files?.length) return;
      event.preventDefault();
      onFiles(fromFileList(files));
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [onFiles]);

  const onPick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const { files } = event.target;
    if (files?.length) onFiles(fromFileList(files));
    /** So that picking the same files again fires `change`. */
    event.target.value = "";
  };

  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-4 text-center transition-colors",
        compact ? "py-5 sm:flex-row sm:justify-between sm:px-6 sm:text-left" : "py-12",
        dragging ? "border-primary bg-primary/5" : "border-border bg-card",
      )}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragging(false);
        void readDroppedFiles(event.dataTransfer).then((picked) => {
          if (picked.length > 0) onFiles(picked);
          else toast.error("Nothing to add: the dropped folder is empty.");
        });
      }}
    >
      <div className="space-y-1">
        <p className="text-sm font-medium">Drop images or folders here, or paste an image</p>
        <p className="text-xs text-pretty text-muted-foreground">
          JPEG, PNG, WebP, AVIF, HEIC, TIFF, GIF, BMP, ICO and SVG. Images stay on this device and are never uploaded.
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">
        <Button type="button" onClick={() => filesRef.current?.click()}>
          <ImagePlusIcon className="size-4" /> Choose images
        </Button>
        <Button type="button" variant="outline" onClick={() => folderRef.current?.click()}>
          <FolderOpenIcon className="size-4" /> Choose folder
        </Button>
      </div>
      <input ref={filesRef} type="file" multiple accept={IMAGE_ACCEPT} className="hidden" onChange={onPick} aria-label="Choose images" />
      <input
        ref={folderRef}
        type="file"
        multiple
        className="hidden"
        onChange={onPick}
        aria-label="Choose folder"
        {...{ webkitdirectory: "" }}
      />
    </div>
  );
}
