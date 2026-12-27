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
import { Checkbox } from "@/components/ui/checkbox";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
  CalendarIcon,
} from "lucide-react";
import { format } from "date-fns";
import { toast } from "sonner";
import { formatBytes } from "@/lib/format";
import { FolderPicker, choicePath, type FolderChoice } from "@/components/folder-picker";
import { createFolder, findUploadConflicts, type UploadConflict } from "@/actions/folders";
import { errorMessage, unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { enqueueUploads, newClientId, type UploadEntry } from "@/lib/upload-queue";
import { nextFreeName, UPLOAD_CONFLICT_BATCH } from "@/lib/paths";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "@/lib/upload-limits";
import { FILE_PASSWORD_MAX, FILE_PASSWORD_MIN } from "@/lib/password-policy";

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
  /** Files to preselect each time the dialog opens (e.g. dropped onto a folder page). */
  initialFiles?: PickedFile[];
}

interface PendingFile {
  id: string;
  file: File;
  /** Sub-path inside the target folder (folder uploads), e.g. `docs/2024`. */
  relativeDir: string;
}

export type PickedFile = Omit<PendingFile, "id">;

type ConflictChoice = "replace" | "keep" | "skip";

/** Name conflicts found when "Start Uploading" is pressed, resolved one by one. */
interface ConflictReview {
  entries: UploadEntry[];
  /** `index` points into `entries`. */
  conflicts: UploadConflict[];
  choices: ConflictChoice[];
  options: { visibility: "PUBLIC" | "PRIVATE"; password: string; expiresAt: string | null };
}

/** Ask the server, in batches, which entries collide with a visible same-named file. */
async function collectConflicts(entries: UploadEntry[]): Promise<UploadConflict[]> {
  const found: UploadConflict[] = [];
  for (let i = 0; i < entries.length; i += UPLOAD_CONFLICT_BATCH) {
    const batch = entries.slice(i, i + UPLOAD_CONFLICT_BATCH);
    const res = unwrap(
      await findUploadConflicts({
        entries: batch.map((e) => ({ folderPath: e.folderPath, name: e.file.name })),
      }),
    );
    for (const c of res) found.push({ ...c, index: c.index + i });
  }
  return found;
}

/**
 * Apply the choices: "replace" becomes a new version (or "keep both" when the
 * user cannot edit that file), "keep both" gets the first free `name (n).ext`
 * in its folder, "skip" drops the entry.
 */
function resolveConflicts(review: ConflictReview): UploadEntry[] {
  const taken = new Map<string, Set<string>>();
  const takenIn = (folder: string) => {
    let set = taken.get(folder);
    if (!set) {
      set = new Set(review.entries.filter((e) => e.folderPath === folder).map((e) => e.file.name));
      taken.set(folder, set);
    }
    return set;
  };
  const out = [...review.entries] as (UploadEntry | null)[];
  review.conflicts.forEach((c, i) => {
    const choice = review.choices[i];
    if (choice === "skip") {
      out[c.index] = null;
      return;
    }
    if (choice === "replace" && c.canReplace) {
      out[c.index] = { ...review.entries[c.index], replaceFileId: c.fileId };
      return;
    }
    const set = takenIn(c.folderPath);
    set.add(c.name);
    for (const t of c.taken) set.add(t);
    const name = nextFreeName(c.name, set);
    set.add(name);
    out[c.index] = { ...review.entries[c.index], name };
  });
  return out.filter((e): e is UploadEntry => e !== null);
}

/** Files from an `<input>`; folder picks carry `webkitRelativePath` ("root/sub/file.txt"). */
export function fromFileList(list: FileList): PickedFile[] {
  return Array.from(list, (file) => ({
    file,
    relativeDir: (file.webkitRelativePath ?? "").split("/").slice(0, -1).join("/"),
  }));
}

/** All children of a dropped directory; `readEntries` returns them in batches. */
function readAllEntries(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = dir.createReader();
  const out: FileSystemEntry[] = [];
  return new Promise((resolve, reject) => {
    const next = () =>
      reader.readEntries((batch) => {
        if (batch.length === 0) return resolve(out);
        out.push(...batch);
        next();
      }, reject);
    next();
  });
}

/** Walk a dropped file or folder; a folder keeps its own name as the top directory. */
async function walkEntry(entry: FileSystemEntry, dir: string, out: PickedFile[]): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    out.push({ file, relativeDir: dir });
  } else if (entry.isDirectory) {
    const sub = dir ? `${dir}/${entry.name}` : entry.name;
    for (const child of await readAllEntries(entry as FileSystemDirectoryEntry)) {
      await walkEntry(child, sub, out);
    }
  }
}

/**
 * Read a drop's files and folders. Call it synchronously from the `drop`
 * handler: the item list is emptied once the event returns. Resolves to an
 * empty list when nothing could be read.
 */
export async function readDroppedFiles(dataTransfer: DataTransfer): Promise<PickedFile[]> {
  const entries = Array.from(dataTransfer.items ?? [], (item) =>
    item.kind === "file" ? item.webkitGetAsEntry() : null,
  ).filter((entry): entry is FileSystemEntry => entry !== null);
  // No entry API (older browsers): plain files only.
  if (entries.length === 0) return fromFileList(dataTransfer.files);
  const picked: PickedFile[] = [];
  try {
    for (const entry of entries) await walkEntry(entry, "", picked);
  } catch {
    toast.error("Some dropped items could not be read.");
  }
  return picked;
}

/** Queue entries for the picked files within the per-file upload limit. */
function toPending(picked: PickedFile[]): PendingFile[] {
  return picked
    .filter(({ file }) => file.size <= MAX_UPLOAD_BYTES)
    .map(({ file, relativeDir }) => ({ id: newClientId(), file, relativeDir }));
}

/** Tell the user which picked files `toPending` drops. */
function reportOversize(picked: PickedFile[]) {
  for (const { file } of picked) {
    if (file.size > MAX_UPLOAD_BYTES) toast.error(`File ${file.name} is larger than the ${MAX_UPLOAD_LABEL} upload limit.`);
  }
}

/**
 * Resolve the selected TTL to an absolute ISO expiry, or null for "never".
 * Computed at start time so relative presets are anchored to the upload moment.
 */
function resolveExpiresAt(preset: TtlPreset, customExpiry: Date | undefined): string | null {
  if (preset === "never") return null;
  if (preset === "custom") {
    return customExpiry && customExpiry.getTime() > Date.now() ? customExpiry.toISOString() : null;
  }
  return new Date(Date.now() + TTL_PRESET_MS[preset]).toISOString();
}

/**
 * Pick files and their settings, then hand them to the background upload
 * queue (`lib/upload-queue`). The dialog closes once uploads start; progress,
 * cancel and retry live in the upload tray, so the app stays usable.
 */
export function UploadDialog({
  isOpen,
  onOpenChange,
  currentFolderPath,
  initialFiles,
}: UploadDialogProps) {
  const [destination, setDestination] = useState<FolderChoice>({
    parent: currentFolderPath,
    newName: null,
  });
  const [destinationOk, setDestinationOk] = useState(false);
  const [visibility, setVisibility] = useState<"PUBLIC" | "PRIVATE">("PRIVATE");
  const [password, setPassword] = useState("");
  const [ttlPreset, setTtlPreset] = useState<TtlPreset>("never");
  const [customExpiry, setCustomExpiry] = useState<Date | undefined>(undefined);
  const [queue, setQueue] = useState<PendingFile[]>(() => toPending(initialFiles ?? []));
  // True only while a new destination folder is being created.
  const [isStarting, setIsStarting] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [review, setReview] = useState<ConflictReview | null>(null);
  const [applyToAll, setApplyToAll] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  if (useChanged(isOpen, currentFolderPath, initialFiles) && isOpen) {
    setDestination({ parent: currentFolderPath, newName: null });
    setVisibility("PRIVATE");
    setPassword("");
    setTtlPreset("never");
    setCustomExpiry(undefined);
    setQueue(toPending(initialFiles ?? []));
    setIsStarting(false);
    setReview(null);
  }
  useEffect(() => {
    if (isOpen && initialFiles) reportOversize(initialFiles);
  }, [isOpen, initialFiles]);

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  // `relativeDir` recreates the picked/dropped folder tree under the destination.
  const addFilesToQueue = (picked: PickedFile[]) => {
    reportOversize(picked);
    const newItems = toPending(picked);
    setQueue((prev) => [...prev, ...newItems]);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    void readDroppedFiles(e.dataTransfer).then((picked) => {
      if (picked.length > 0) addFilesToQueue(picked);
      else toast.error("The dropped folder is empty.");
    });
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      addFilesToQueue(fromFileList(e.target.files));
    }
  };

  const removeQueueItem = (id: string) => {
    setQueue((prev) => prev.filter((item) => item.id !== id));
  };

  const startUpload = async () => {
    if (queue.length === 0 || isStarting) return;
    if (!destinationOk) {
      toast.error("Choose a destination folder you can upload to.");
      return;
    }
    const expiresAt = resolveExpiresAt(ttlPreset, customExpiry);
    if (ttlPreset === "custom" && !expiresAt) {
      toast.error("Pick a future expiration date, or choose “Never expires”.");
      return;
    }
    const pwLen = Array.from(password).length;
    if (pwLen > 0 && (pwLen < FILE_PASSWORD_MIN || pwLen > FILE_PASSWORD_MAX)) {
      toast.error(
        `Password must be ${FILE_PASSWORD_MIN}-${FILE_PASSWORD_MAX} characters, or leave it empty.`,
      );
      return;
    }

    const options = { visibility, password, expiresAt };
    let basePath = choicePath(destination);
    if (!destination.newName) {
      // A folder created by this upload is empty: only existing ones can clash.
      const entries = toEntries(basePath);
      setIsStarting(true);
      try {
        const conflicts = await collectConflicts(entries);
        if (conflicts.length > 0) {
          setApplyToAll(false);
          setReview({ entries, conflicts, choices: [], options });
          return;
        }
      } catch (err) {
        setIsStarting(false);
        toast.error(errorMessage(err, "Could not check for existing files"));
        return;
      }
      launch(entries, options);
      return;
    }

    setIsStarting(true);
    try {
      const { path } = unwrap(
        await createFolder({ parentPath: destination.parent, name: destination.newName }),
      );
      basePath = path;
      toast.success(`Folder "${destination.newName}" created`);
    } catch (err) {
      setIsStarting(false);
      toast.error(errorMessage(err, "Could not create the folder"));
      return;
    }
    launch(toEntries(basePath), options);
  };

  /** Queue items mapped to their final folders (folder uploads keep their tree). */
  const toEntries = (basePath: string): UploadEntry[] => {
    let root = basePath.trim();
    if (!root.startsWith("/")) root = "/" + root;
    return queue.map((item) => ({
      file: item.file,
      folderPath: (item.relativeDir ? `${root}/${item.relativeDir}` : root).replace(/\/+/g, "/"),
    }));
  };

  const launch = (entries: UploadEntry[], options: ConflictReview["options"]) => {
    setIsStarting(false);
    setReview(null);
    if (entries.length === 0) {
      toast.info("Nothing to upload: every file was skipped.");
      onOpenChange(false);
      return;
    }
    enqueueUploads(entries, options);
    toast.info(
      `Uploading ${entries.length} file${entries.length === 1 ? "" : "s"} in the background`,
    );
    onOpenChange(false);
  };

  const current = review ? review.conflicts[review.choices.length] : null;
  const remaining = review ? review.conflicts.length - review.choices.length : 0;

  const choose = (choice: ConflictChoice) => {
    if (!review) return;
    const choices = applyToAll
      ? [...review.choices, ...Array<ConflictChoice>(remaining).fill(choice)]
      : [...review.choices, choice];
    const next = { ...review, choices };
    if (choices.length < review.conflicts.length) {
      setReview(next);
      return;
    }
    launch(resolveConflicts(next), review.options);
  };

  const cancelReview = () => {
    setReview(null);
    setIsStarting(false);
  };

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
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
                disabled={isStarting}
              />
            </Field>

            <Field>
              <FieldLabel htmlFor="upload-visibility">Visibility</FieldLabel>
              <Select
                value={visibility}
                onValueChange={(val: "PUBLIC" | "PRIVATE") =>
                  setVisibility(val)
                }
                disabled={isStarting}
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
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={`At least ${FILE_PASSWORD_MIN} characters`}
              disabled={isStarting}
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
                disabled={isStarting}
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
                      disabled={isStarting}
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
            onClick={() => !isStarting && fileInputRef.current?.click()}
            className={`flex flex-col items-center justify-center border-2 border-dashed rounded-lg p-6 sm:p-10 cursor-pointer text-center transition-colors ${
              dragActive
                ? "border-primary bg-primary/5"
                : "border-muted hover:border-primary/50"
            } ${isStarting ? "pointer-events-none opacity-50" : ""}`}
          >
            <UploadCloud className="size-10 text-muted-foreground mb-3" />
            <p className="text-sm font-semibold">
              Drag & drop files or folders here, or click to browse
            </p>
            <p className="text-xs text-muted-foreground mt-1">
              Supports any file type. Up to {MAX_UPLOAD_LABEL} per file. Folders keep their subfolders.
            </p>
            <input
              type="file"
              ref={fileInputRef}
              onChange={(e) => {
                handleFileSelect(e);
                e.target.value = "";
              }}
              multiple
              className="hidden"
            />
          </div>

          <div className="flex justify-center -mt-2">
            <Button
              type="button"
              variant="link"
              size="sm"
              disabled={isStarting}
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
                Selected ({queue.length} files)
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
                      </div>

                      {!isStarting && (
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => removeQueueItem(item.id)}
                          className="size-7 -mr-1.5 -mt-1"
                          aria-label={`Remove ${item.file.name}`}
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
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
          <Button
            type="button"
            onClick={startUpload}
            disabled={!destinationOk || queue.length === 0 || isStarting}
          >
            Start Uploading
          </Button>
        </DialogFooter>
      </DialogContent>

      <AlertDialog open={!!current} onOpenChange={(open) => !open && cancelReview()}>
        {current && review && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                File already exists
                {review.conflicts.length > 1 && (
                  <span className="ml-2 text-sm font-normal text-muted-foreground tabular-nums">
                    {review.choices.length + 1} of {review.conflicts.length}
                  </span>
                )}
              </AlertDialogTitle>
              <AlertDialogDescription className="break-words">
                &quot;{current.name}&quot; is already in {current.folderPath}.{" "}
                {current.canReplace
                  ? "Replace saves your upload as a new version of it; its sharing, password and expiry stay as they are."
                  : "You can't edit the existing file, so Replace keeps both instead."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {remaining > 1 && (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={applyToAll}
                  onCheckedChange={(checked) => setApplyToAll(!!checked)}
                />
                Do this for the remaining {remaining} conflicts
              </label>
            )}
            <AlertDialogFooter className="gap-2 sm:gap-2">
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <Button variant="outline" onClick={() => choose("skip")}>
                Skip
              </Button>
              <Button variant="outline" onClick={() => choose("keep")}>
                Keep both
              </Button>
              <Button onClick={() => choose("replace")} autoFocus>
                Replace
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </Dialog>
  );
}
