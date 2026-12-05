"use client";

import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldDescription } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  UploadCloud,
  FileIcon,
  X,
  CheckCircle2,
  AlertCircle,
  CalendarIcon,
} from "lucide-react";
import { format } from "date-fns";
import { toast } from "sonner";
import { formatBytes } from "@/lib/format";
import { FolderPicker, choicePath, type FolderChoice } from "@/components/folder-picker";
import { createFolder } from "@/actions/folders";
import { unwrap } from "@/lib/result";

type TtlPreset = "never" | "1h" | "24h" | "7d" | "30d" | "custom";

const TTL_PRESET_MS: Record<Exclude<TtlPreset, "never" | "custom">, number> = {
  "1h": 60 * 60 * 1000,
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

interface UploadDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  currentFolderPath: string;
  onSuccess: () => void;
}

interface UploadQueueItem {
  id: string;
  file: File;
  /** Sub-path inside the target folder (folder uploads), e.g. `docs/2024`. */
  relativeDir: string;
  progress: number;
  status: "waiting" | "uploading" | "success" | "error";
  errorMsg?: string;
}

export function UploadDialog({
  isOpen,
  onOpenChange,
  currentFolderPath,
  onSuccess,
}: UploadDialogProps) {
  const [destination, setDestination] = useState<FolderChoice>({
    parent: currentFolderPath,
    newName: null,
  });
  const [destinationOk, setDestinationOk] = useState(false);
  // Resolved at upload start (after creating a new folder); read by the
  // sequential uploader, which runs outside React's render cycle.
  const uploadPathRef = useRef(currentFolderPath);
  const [visibility, setVisibility] = useState<"PUBLIC" | "PRIVATE">("PRIVATE");
  const [password, setPassword] = useState("");
  const [ttlPreset, setTtlPreset] = useState<TtlPreset>("never");
  const [customExpiry, setCustomExpiry] = useState<Date | undefined>(undefined);
  const [queue, setQueue] = useState<UploadQueueItem[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const activeXhrRef = useRef<XMLHttpRequest | null>(null);

  useEffect(() => {
    if (isOpen) {
      setDestination({ parent: currentFolderPath, newName: null });
      setVisibility("PRIVATE");
      setPassword("");
      setTtlPreset("never");
      setCustomExpiry(undefined);
      setQueue([]);
      setIsUploading(false);
    }
  }, [isOpen, currentFolderPath]);

  /**
   * Resolve the selected TTL to an absolute ISO expiry, or null for "never".
   * Computed at send time so relative presets are anchored to the upload moment.
   */
  const resolveExpiresAt = (): string | null => {
    if (ttlPreset === "never") return null;
    if (ttlPreset === "custom") {
      return customExpiry && customExpiry.getTime() > Date.now()
        ? customExpiry.toISOString()
        : null;
    }
    return new Date(Date.now() + TTL_PRESET_MS[ttlPreset]).toISOString();
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const addFilesToQueue = (fileList: FileList) => {
    const newItems: UploadQueueItem[] = [];
    for (let i = 0; i < fileList.length; i++) {
      const file = fileList[i];
      if (file.size > 2 * 1024 * 1024 * 1024) {
        toast.error(`File ${file.name} exceeds the 2 GiB upload limit.`);
        continue;
      }
      // Folder picks expose `webkitRelativePath` ("root/sub/file.txt"); keep
      // the directory part so the tree is recreated under the target folder.
      const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? "";
      const relativeDir = relative.split("/").slice(0, -1).join("/");
      newItems.push({
        id: Math.random().toString(36).substring(7),
        file,
        relativeDir,
        progress: 0,
        status: "waiting",
      });
    }
    setQueue((prev) => [...prev, ...newItems]);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      addFilesToQueue(e.dataTransfer.files);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      addFilesToQueue(e.target.files);
    }
  };

  const removeQueueItem = (id: string) => {
    if (isUploading) return;
    setQueue((prev) => prev.filter((item) => item.id !== id));
  };

  const startUpload = async () => {
    if (queue.length === 0 || isUploading) return;
    if (!destinationOk) {
      toast.error("Choose a destination folder you can upload to.");
      return;
    }
    if (
      ttlPreset === "custom" &&
      (!customExpiry || customExpiry.getTime() <= Date.now())
    ) {
      toast.error("Pick a future expiration date, or choose “Never expires”.");
      return;
    }
    const pwLen = Array.from(password).length;
    if (pwLen > 0 && (pwLen < 4 || pwLen > 8)) {
      toast.error("Password must be 4-8 characters, or leave it empty.");
      return;
    }
    setIsUploading(true);
    if (destination.newName) {
      try {
        const { path } = unwrap(
          await createFolder({ parentPath: destination.parent, name: destination.newName }),
        );
        uploadPathRef.current = path;
        setDestination({ parent: path, newName: null });
        toast.success(`Folder "${destination.newName}" created`);
      } catch (err) {
        setIsUploading(false);
        toast.error(err instanceof Error ? err.message : "Could not create the folder");
        return;
      }
    } else {
      uploadPathRef.current = choicePath(destination);
    }
    uploadSequentially(0);
  };

  const uploadSequentially = (index: number) => {
    if (index >= queue.length) {
      setIsUploading(false);
      toast.success("All uploads completed");
      onSuccess();
      return;
    }

    const item = queue[index];
    if (item.status === "success") {
      uploadSequentially(index + 1);
      return;
    }

    setQueue((prev) =>
      prev.map((q, idx) => (idx === index ? { ...q, status: "uploading" } : q)),
    );

    const xhr = new XMLHttpRequest();
    activeXhrRef.current = xhr;
    xhr.open("POST", "/api/files/upload", true);

    xhr.setRequestHeader("Content-Length", item.file.size.toString());

    // Headers are ASCII-only: names and folders travel URI-encoded and the
    // server decodes them, so non-Latin file names survive intact.
    xhr.setRequestHeader("X-Display-Name", encodeURIComponent(item.file.name));

    xhr.setRequestHeader(
      "Content-Type",
      item.file.type || "application/octet-stream",
    );

    let cleanFolder = uploadPathRef.current.trim();
    if (!cleanFolder.startsWith("/")) {
      cleanFolder = "/" + cleanFolder;
    }
    if (item.relativeDir) cleanFolder = `${cleanFolder}/${item.relativeDir}`;
    cleanFolder = cleanFolder.replace(/\/+/g, "/");
    xhr.setRequestHeader("X-Folder-Path", encodeURIComponent(cleanFolder));
    xhr.setRequestHeader("X-Visibility", visibility);
    if (password) {
      xhr.setRequestHeader("X-File-Password", encodeURIComponent(password));
    }

    const expiresAt = resolveExpiresAt();
    if (expiresAt) {
      xhr.setRequestHeader("X-Expires-At", expiresAt);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        const percentage = Math.round((event.loaded / event.total) * 100);
        setQueue((prev) =>
          prev.map((q, idx) =>
            idx === index ? { ...q, progress: percentage } : q,
          ),
        );
      }
    };

    xhr.onload = () => {
      activeXhrRef.current = null;
      if (xhr.status === 201) {
        setQueue((prev) =>
          prev.map((q, idx) =>
            idx === index ? { ...q, status: "success", progress: 100 } : q,
          ),
        );
        // The server reports identical files the user can already see.
        try {
          const res = JSON.parse(xhr.responseText) as {
            duplicates?: { displayName: string; folderPath: string }[];
          };
          const dup = res.duplicates?.[0];
          if (dup) {
            toast.info(
              `"${item.file.name}" is identical to "${dup.displayName}" in ${dup.folderPath}.`,
            );
          }
        } catch {
          // Response without a body is fine.
        }
        uploadSequentially(index + 1);
      } else {
        let errorMsg = "Upload failed";
        try {
          const res = JSON.parse(xhr.responseText);
          errorMsg = res.message || errorMsg;
        } catch {}

        if (xhr.status === 429) {
          errorMsg =
            "Slow down. Upload rate limit exceeded. Please wait a moment.";
        }

        setQueue((prev) =>
          prev.map((q, idx) =>
            idx === index ? { ...q, status: "error", errorMsg } : q,
          ),
        );
        setIsUploading(false);
        toast.error(`Upload failed for ${item.file.name}: ${errorMsg}`);
      }
    };

    xhr.onerror = () => {
      activeXhrRef.current = null;
      setQueue((prev) =>
        prev.map((q, idx) =>
          idx === index
            ? { ...q, status: "error", errorMsg: "Network error" }
            : q,
        ),
      );
      setIsUploading(false);
      toast.error(`Network error uploading ${item.file.name}`);
    };

    xhr.send(item.file);
  };

  const cancelUpload = () => {
    if (activeXhrRef.current) {
      activeXhrRef.current.abort();
      activeXhrRef.current = null;
    }
    setIsUploading(false);
    setQueue((prev) =>
      prev.map((q) =>
        q.status === "uploading" ? { ...q, status: "waiting", progress: 0 } : q,
      ),
    );
    toast.info("Upload paused");
  };

  const handleClose = () => {
    if (isUploading) {
      if (
        confirm(
          "Uploading is in progress. Are you sure you want to close and cancel?",
        )
      ) {
        cancelUpload();
      } else {
        return;
      }
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={isOpen} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-lg md:max-w-xl max-h-[90dvh] flex flex-col p-6">
        <DialogHeader>
          <DialogTitle>Upload Files</DialogTitle>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-4 pr-1 py-1">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Field className="md:col-span-2">
              <FieldLabel htmlFor="upload-folder">Destination folder</FieldLabel>
              <FolderPicker
                id="upload-folder"
                value={destination}
                onChange={setDestination}
                onValidityChange={setDestinationOk}
                disabled={isUploading}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="upload-visibility">Visibility</FieldLabel>
              <Select
                value={visibility}
                onValueChange={(val: "PUBLIC" | "PRIVATE") =>
                  setVisibility(val)
                }
                disabled={isUploading}
              >
                <SelectTrigger id="upload-visibility">
                  <SelectValue placeholder="Select visibility" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="PRIVATE">Private</SelectItem>
                  <SelectItem value="PUBLIC">Public</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>

          <Field>
            <FieldLabel htmlFor="upload-password">Access Password (optional)</FieldLabel>
            <Input
              id="upload-password"
              type="password"
              autoComplete="new-password"
              maxLength={16}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="4-8 characters"
              disabled={isUploading}
            />
            <FieldDescription>
              {visibility === "PUBLIC"
                ? "Public files are visible to anyone, including visitors who are not signed in. "
                : ""}
              With a password, viewers must enter it before viewing or downloading.
            </FieldDescription>
          </Field>

          <Field>
            <FieldLabel htmlFor="upload-ttl">Auto Expiration (TTL)</FieldLabel>
            <div className="flex items-center gap-2">
              <Select
                value={ttlPreset}
                onValueChange={(val: TtlPreset) => setTtlPreset(val)}
                disabled={isUploading}
              >
                <SelectTrigger id="upload-ttl" className="flex-1">
                  <SelectValue placeholder="Select expiration" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="never">Never expires</SelectItem>
                  <SelectItem value="1h">1 hour</SelectItem>
                  <SelectItem value="24h">24 hours</SelectItem>
                  <SelectItem value="7d">7 days</SelectItem>
                  <SelectItem value="30d">30 days</SelectItem>
                  <SelectItem value="custom">Custom date…</SelectItem>
                </SelectContent>
              </Select>

              {ttlPreset === "custom" && (
                <Popover>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      className="justify-start text-left font-normal"
                      disabled={isUploading}
                    >
                      <CalendarIcon className="mr-2 h-4 w-4" />
                      {customExpiry ? (
                        format(customExpiry, "PP")
                      ) : (
                        <span>Pick a date</span>
                      )}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="end">
                    <Calendar
                      mode="single"
                      selected={customExpiry}
                      onSelect={setCustomExpiry}
                      disabled={(date) => date < new Date()}
                    />
                  </PopoverContent>
                </Popover>
              )}
            </div>
            <FieldDescription>
              {ttlPreset === "never"
                ? "Files are kept until manually deleted."
                : "Once expired, the file becomes inaccessible and is soft-deleted."}
            </FieldDescription>
          </Field>

          <div
            onDragEnter={handleDrag}
            onDragOver={handleDrag}
            onDragLeave={handleDrag}
            onDrop={handleDrop}
            onClick={() => !isUploading && fileInputRef.current?.click()}
            className={`flex flex-col items-center justify-center border-2 border-dashed rounded-lg p-6 sm:p-10 cursor-pointer text-center transition-colors ${
              dragActive
                ? "border-primary bg-primary/5"
                : "border-muted hover:border-primary/50"
            } ${isUploading ? "pointer-events-none opacity-50" : ""}`}
          >
            <UploadCloud className="size-10 text-muted-foreground mb-3" />
            <p className="text-sm font-semibold">
              Drag & drop files here, or click to browse
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              Supports any file type. Up to 2 GiB per file.
            </p>
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileSelect}
              multiple
              className="hidden"
            />
          </div>

          <div className="flex justify-center -mt-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              disabled={isUploading}
              onClick={() => folderInputRef.current?.click()}
            >
              Or upload a whole folder
            </Button>
            <input
              type="file"
              ref={folderInputRef}
              onChange={(e) => {
                handleFileSelect(e);
                e.target.value = "";
              }}
              multiple
              className="hidden"
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
            />
          </div>

          {queue.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                Upload Queue ({queue.length} files)
              </h3>
              <ScrollArea className="h-[min(200px,30dvh)] rounded-lg border bg-muted/10 p-2 sm:p-4">
                <div className="space-y-3">
                  {queue.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-start gap-3 p-2.5 rounded border bg-card text-sm"
                    >
                      <FileIcon className="size-5 text-muted-foreground shrink-0 mt-0.5" />
                      <div className="flex-1 min-w-0 space-y-1.5">
                        <div className="flex min-w-0 items-center justify-between gap-2">
                          <span
                            className="min-w-0 truncate font-medium"
                            title={item.relativeDir ? `${item.relativeDir}/${item.file.name}` : item.file.name}
                          >
                            {item.relativeDir ? `${item.relativeDir}/${item.file.name}` : item.file.name}
                          </span>
                          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                            {formatBytes(item.file.size.toString())}
                          </span>
                        </div>

                        {item.status === "uploading" && (
                          <div className="space-y-1">
                            <Progress value={item.progress} className="h-1" />
                            <div className="flex justify-between text-xs text-muted-foreground">
                              <span>Uploading...</span>
                              <span>{item.progress}%</span>
                            </div>
                          </div>
                        )}

                        {item.status === "success" && (
                          <div className="flex items-center text-xs text-zinc-600 dark:text-zinc-400 gap-1">
                            <CheckCircle2 className="size-3.5" /> Complete
                          </div>
                        )}

                        {item.status === "error" && (
                          <div className="flex items-start text-xs text-destructive gap-1 leading-normal">
                            <AlertCircle className="size-3.5 shrink-0 mt-0.5" />
                            <span>{item.errorMsg || "Upload failed"}</span>
                          </div>
                        )}

                        {item.status === "waiting" && (
                          <span className="text-xs text-muted-foreground">
                            Waiting...
                          </span>
                        )}
                      </div>

                      {!isUploading && item.status !== "success" && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => removeQueueItem(item.id)}
                          className="size-7 -mr-1.5 -mt-1"
                        >
                          <X className="size-4" />
                        </Button>
                      )}
                    </div>
                  ))}
                </div>
              </ScrollArea>
            </div>
          )}
        </div>

        <DialogFooter className="flex gap-2 sm:justify-end border-t pt-4 mt-4 shrink-0">
          <Button
            type="button"
            variant="outline"
            onClick={handleClose}
            disabled={isUploading && !activeXhrRef.current}
          >
            Close
          </Button>

          {isUploading ? (
            <Button type="button" variant="destructive" onClick={cancelUpload}>
              Pause Upload
            </Button>
          ) : (
            <Button
              type="button"
              onClick={startUpload}
              disabled={
                !destinationOk ||
                queue.length === 0 ||
                queue.every((item) => item.status === "success")
              }
            >
              Start Uploading
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
