"use client";

import { useRef, useState, type ReactNode } from "react";
import { UploadCloud } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { UploadDialog, readDroppedFiles, type PickedFile } from "@/components/upload-dialog";

interface FolderDropZoneProps {
  currentFolderPath: string;
  /** Drops are ignored (and no overlay shows) without upload access. */
  canUpload: boolean;
  className?: string;
  children: ReactNode;
}

/** Only OS file drags carry "Files"; in-app drags and text selections do not. */
function isFileDrag(e: React.DragEvent): boolean {
  return Array.from(e.dataTransfer.types).includes("Files");
}

/**
 * Lets files and folders be dropped anywhere on an open folder's page. The
 * drop opens the upload dialog with them preselected and the folder as the
 * destination, so visibility, password and expiry are still chosen there.
 */
export function FolderDropZone({
  currentFolderPath,
  canUpload,
  className,
  children,
}: FolderDropZoneProps) {
  const [dragActive, setDragActive] = useState(false);
  const [dropped, setDropped] = useState<PickedFile[] | undefined>(undefined);
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  /** dragenter/dragleave also fire when crossing child elements. */
  const depth = useRef(0);

  /**
   * Events from portaled content (open dialogs, menus) bubble through the
   * React tree but are not inside this element: leave those alone.
   */
  const accepts = (e: React.DragEvent) =>
    canUpload && isFileDrag(e) && e.currentTarget.contains(e.target as Node);

  const reset = () => {
    depth.current = 0;
    setDragActive(false);
  };

  const folderName =
    currentFolderPath === "/" ? "Files" : currentFolderPath.split("/").filter(Boolean).pop();

  return (
    <div
      className={cn("relative", className)}
      onDragEnter={(e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        depth.current += 1;
        setDragActive(true);
      }}
      onDragOver={(e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!accepts(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (depth.current === 0) setDragActive(false);
      }}
      onDrop={(e) => {
        if (!accepts(e)) return;
        e.preventDefault();
        reset();
        void readDroppedFiles(e.dataTransfer).then((picked) => {
          if (picked.length === 0) {
            toast.error("Nothing to upload: the dropped folder is empty.");
            return;
          }
          setDropped(picked);
          setIsUploadOpen(true);
        });
      }}
    >
      {children}

      {dragActive && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-primary/5 backdrop-blur-[1px]"
        >
          <div className="flex flex-col items-center gap-2 rounded-lg bg-background/90 px-6 py-4 text-center shadow-sm">
            <UploadCloud className="size-10 text-primary" />
            <p className="text-sm font-semibold">Drop to upload to {folderName}</p>
            <p className="text-xs text-muted-foreground">
              You can set visibility, password and expiry next.
            </p>
          </div>
        </div>
      )}

      {canUpload && (
        <UploadDialog
          isOpen={isUploadOpen}
          onOpenChange={setIsUploadOpen}
          currentFolderPath={currentFolderPath}
          initialFiles={dropped}
        />
      )}
    </div>
  );
}
