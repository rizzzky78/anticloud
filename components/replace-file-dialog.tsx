"use client";

import { useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { AlertCircle, UploadCloud } from "lucide-react";
import { toast } from "sonner";
import { formatBytes } from "@/lib/format";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "@/lib/upload-limits";

interface ReplaceFileDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  fileId: string;
  fileName: string;
  onSuccess: () => void;
}

export function ReplaceFileDialog({
  isOpen,
  onOpenChange,
  fileId,
  fileName,
  onSuccess,
}: ReplaceFileDialogProps) {
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState(0);
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      const picked = e.target.files[0];
      if (picked.size > MAX_UPLOAD_BYTES) {
        toast.error(`${picked.name} is larger than the ${MAX_UPLOAD_LABEL} upload limit.`);
      } else {
        setFile(picked);
      }
    }
    e.target.value = "";
  };

  const handleUpload = () => {
    if (!file) return;

    setIsUploading(true);
    setProgress(0);

    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api/files/${fileId}/replace`, true);
    xhr.setRequestHeader("Content-Length", file.size.toString());
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        const percentage = Math.round((event.loaded / event.total) * 100);
        setProgress(percentage);
      }
    };

    xhr.onload = () => {
      setIsUploading(false);
      if (xhr.status === 200) {
        toast.success("File content replaced successfully");
        setFile(null);
        onOpenChange(false);
        onSuccess();
      } else {
        let errMsg = "Failed to replace file content";
        try {
          const res = JSON.parse(xhr.responseText);
          errMsg = res.message || errMsg;
        } catch {}
        toast.error(errMsg);
      }
    };

    xhr.onerror = () => {
      setIsUploading(false);
      toast.error("Network error during upload");
    };

    xhr.send(file);
  };

  const handleClose = () => {
    if (isUploading) return;
    setFile(null);
    setProgress(0);
    onOpenChange(false);
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Upload a new version</DialogTitle>
        </DialogHeader>

        <div className="space-y-4 py-2">
          <div className="flex gap-3 rounded-lg border bg-muted/50 p-4 text-sm">
            <AlertCircle className="size-5 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold">This replaces the current content</p>
              <p className="text-muted-foreground">
                You are about to upload new content for <strong>{fileName}</strong>.
                Links and downloads will serve the new content. The current content
                moves to the Versions tab, which keeps only the most recent versions.
              </p>
            </div>
          </div>

          {!file ? (
            <div
              onClick={() => fileInputRef.current?.click()}
              className="flex flex-col items-center justify-center border-2 border-dashed border-muted hover:border-primary/50 rounded-lg p-8 cursor-pointer transition-colors"
            >
              <UploadCloud className="size-8 text-muted-foreground mb-2" />
              <span className="text-sm font-medium">Click to select new file</span>
              <span className="text-xs text-muted-foreground mt-1">
                Up to {MAX_UPLOAD_LABEL}
              </span>
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleFileChange}
                className="hidden"
              />
            </div>
          ) : (
            <div className="rounded-lg border p-4 bg-muted/30">
              <div className="mb-2 flex min-w-0 items-center justify-between gap-2 text-sm">
                <span className="min-w-0 truncate font-medium" title={file.name}>
                  {file.name}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {formatBytes(file.size.toString())}
                </span>
              </div>
              {isUploading && (
                <div className="space-y-2">
                  <Progress value={progress} className="h-1.5" />
                  <div className="flex justify-between text-xs text-muted-foreground">
                    <span>Uploading...</span>
                    <span>{progress}%</span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            onClick={handleClose}
            disabled={isUploading}
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={handleUpload}
            disabled={!file || isUploading}
          >
            {isUploading ? "Uploading..." : "Replace content"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
