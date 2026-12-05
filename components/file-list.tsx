"use client";

import { useState } from "react";
import Link from "next/link";
import {
  Table,
  TableBody,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  FolderIcon,
  UploadCloud,
  Download,
  List,
  LayoutGrid,
  Trash2,
  Loader2,
} from "lucide-react";
import { FileBucket, FileListEntry } from "@/lib/file-list";
import { FileRow } from "@/components/file-row";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useRouter } from "next/navigation";
import { UploadDialog } from "@/components/upload-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { useJobs } from "@/components/jobs-context";
import { bulkSoftDeleteFiles } from "@/actions/file-config";
import { unwrap } from "@/lib/result";
import { canManage } from "@/lib/ui-access";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

interface FileListProps {
  buckets?: FileBucket[];
  subfolders?: string[];
  folderPaths?: string[];
  userId?: string;
  userRole?: string;
  currentFolderPath?: string;
  files?: any[];
  /** Header label override (e.g. "Starred"); defaults to the folder name. */
  title?: string;
}

export function FileList({
  buckets: propBuckets = [],
  subfolders = [],
  folderPaths = [],
  userId = "",
  userRole = "",
  currentFolderPath = "",
  files,
  title,
}: FileListProps) {
  const router = useRouter();
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [isDownloading, setIsDownloading] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const { addJob } = useJobs();

  const handleSelectChange = (fileId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(fileId);
      } else {
        next.delete(fileId);
      }
      return next;
    });
  };

  const handleSelectAll = (bucketFiles: FileListEntry[], checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      bucketFiles.forEach((file) => {
        if (checked) {
          next.add(file.id);
        } else {
          next.delete(file.id);
        }
      });
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleBulkDownload = async () => {
    if (selectedIds.size === 0) return;
    setIsDownloading(true);
    const toastId = toast.loading(
      `Preparing bulk download for ${selectedIds.size} files...`,
    );

    try {
      const res = await fetch("/api/files/bulk-download", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          fileIds: Array.from(selectedIds),
        }),
      });

      if (!res.ok) {
        const errData = await res.json();
        throw new Error(errData.message || "Bulk download failed");
      }

      const contentType = res.headers.get("content-type");
      if (contentType && contentType.includes("application/json")) {
        const data = await res.json();
        if (data.async && data.jobId) {
          addJob(data.jobId);
          toast.success("Download job enqueued!", {
            id: toastId,
            description: "Track progress in your task console.",
          });
          clearSelection();
        } else {
          toast.error("Invalid response from server", { id: toastId });
        }
      } else {
        const blob = await res.blob();
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "archive.zip";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.URL.revokeObjectURL(url);
        toast.success("Download started!", { id: toastId });
        clearSelection();
      }
    } catch (err: any) {
      toast.error(err.message || "Failed to download files", { id: toastId });
    } finally {
      setIsDownloading(false);
    }
  };

  const handleBulkDelete = async () => {
    if (manageableSelectedIds.length === 0) return;
    setIsDeleting(true);
    const count = manageableSelectedIds.length;
    const toastId = toast.loading(
      `Moving ${count} ${count === 1 ? "file" : "files"} to recycle bin...`,
    );

    try {
      const { deleted, failed } = unwrap(await bulkSoftDeleteFiles({
        fileIds: manageableSelectedIds,
      }));

      if (deleted.length > 0 && failed.length === 0) {
        toast.success(
          `Moved ${deleted.length} ${
            deleted.length === 1 ? "file" : "files"
          } to recycle bin`,
          { id: toastId },
        );
      } else if (deleted.length > 0 && failed.length > 0) {
        toast.warning(
          `Moved ${deleted.length} to recycle bin, ${failed.length} could not be deleted`,
          { id: toastId },
        );
      } else {
        toast.error(failed[0]?.reason || "Failed to delete files", {
          id: toastId,
        });
      }

      setIsDeleteOpen(false);
      clearSelection();
      router.refresh();
    } catch (err: any) {
      toast.error(err?.message || "Failed to delete files", { id: toastId });
    } finally {
      setIsDeleting(false);
    }
  };

  const getFolderName = (path: string) => {
    const segments = path.split("/").filter(Boolean);
    return segments[segments.length - 1] || path;
  };

  const buckets = files
    ? [
        {
          key: "results",
          label: `Search Results (${files.length})`,
          files: files as any,
        },
      ]
    : propBuckets;

  const hasContent =
    buckets.some((b) => b.files.length > 0) || subfolders.length > 0;

  // Delete is restricted to files the user owns or can administer. Selection
  // itself stays open so bulk-download still works on any viewable file, but
  // the Delete action only ever targets this manageable subset — mirroring the
  // server-side `assertWriteAccess` check.
  const fileById = new Map<string, FileListEntry>(
    buckets.flatMap((b) =>
      (b.files as FileListEntry[]).map((f) => [f.id, f] as [string, FileListEntry]),
    ),
  );
  const manageableSelectedIds = Array.from(selectedIds).filter((id) => {
    const file = fileById.get(id);
    return file ? canManage(file, userId, userRole) : false;
  });

  const handleSuccess = () => {
    router.refresh();
  };

  if (!hasContent) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center py-8 sm:py-12">
        <EmptyState
          icon={<FolderIcon className="size-10 text-muted-foreground" />}
          title={
            currentFolderPath === "/"
              ? "No files yet"
              : `No files in ${getFolderName(currentFolderPath)}`
          }
          description="Upload a file or create a folder to get started."
        >
          <Button onClick={() => setIsUploadOpen(true)} className="mt-4 gap-2">
            <UploadCloud className="size-4" /> Upload File
          </Button>
        </EmptyState>

        <UploadDialog
          isOpen={isUploadOpen}
          onOpenChange={setIsUploadOpen}
          currentFolderPath={currentFolderPath}
          onSuccess={handleSuccess}
        />
      </div>
    );
  }

  return (
    <div
      className={`flex w-full min-w-0 flex-col gap-5 sm:gap-6 ${selectedIds.size > 0 ? "pb-20" : ""}`}
    >
      {/* Google Drive style view toggle toolbar */}
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 truncate text-sm font-medium text-muted-foreground">
          {title ??
            (currentFolderPath === "/"
              ? "My Drive"
              : getFolderName(currentFolderPath))}
        </div>
        <div
          role="group"
          aria-label="View mode"
          className="flex shrink-0 items-center gap-1 rounded-full bg-muted p-1"
        >
          <Button
            variant={viewMode === "list" ? "default" : "ghost"}
            size="icon-sm"
            onClick={() => setViewMode("list")}
            className="size-9 cursor-pointer rounded-full md:size-8"
            title="List view"
            aria-label="List view"
            aria-pressed={viewMode === "list"}
          >
            <List className="size-4" />
          </Button>
          <Button
            variant={viewMode === "grid" ? "default" : "ghost"}
            size="icon-sm"
            onClick={() => setViewMode("grid")}
            className="size-9 cursor-pointer rounded-full md:size-8"
            title="Grid view"
            aria-label="Grid view"
            aria-pressed={viewMode === "grid"}
          >
            <LayoutGrid className="size-4" />
          </Button>
        </div>
      </div>

      {/* Folders Section */}
      {subfolders.length > 0 && (
        <div className="flex flex-col gap-3">
          <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            Folders
          </h2>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] gap-2 sm:gap-3">
            {subfolders.map((path) => {
              const folderName = getFolderName(path);
              return (
                <Link
                  key={path}
                  href={`/files?folderPath=${encodeURIComponent(path)}`}
                  className="flex min-h-12 min-w-0 items-center gap-3 rounded-xl border bg-card p-2.5 shadow-xs transition-colors outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-muted/60 sm:p-3"
                >
                  <div className="shrink-0 rounded border border-zinc-200/50 bg-zinc-100 p-2 text-zinc-600 dark:border-zinc-700/50 dark:bg-zinc-800 dark:text-zinc-400">
                    <FolderIcon className="size-4 shrink-0" />
                  </div>
                  <span
                    className="text-sm font-medium truncate"
                    title={folderName}
                  >
                    {folderName}
                  </span>
                </Link>
              );
            })}
          </div>
        </div>
      )}

      {/* Files Section */}
      {buckets.map((bucket) => {
        if (bucket.files.length === 0) return null;
        return (
          <div key={bucket.key} className="flex flex-col gap-3">
            <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              {bucket.label}
            </h2>
            {viewMode === "list" ? (
              <div className="overflow-hidden rounded-xl border bg-card shadow-xs">
                <Table className="table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-11 py-0 pr-0 pl-1 sm:w-12 sm:pl-2">
                        <div className="flex size-10 items-center justify-center">
                        <Checkbox
                          checked={
                            bucket.files.length > 0 &&
                            bucket.files.every((f: any) =>
                              selectedIds.has(f.id),
                            )
                          }
                          onCheckedChange={(checked) =>
                            handleSelectAll(bucket.files, !!checked)
                          }
                          aria-label="Select all files in this section"
                        />
                        </div>
                      </TableHead>
                      <TableHead className="py-3 pr-2 pl-2 sm:pl-3">Name</TableHead>
                      <TableHead className="hidden w-24 py-3 sm:table-cell">
                        Size
                      </TableHead>
                      <TableHead className="hidden w-48 py-3 md:table-cell">
                        Access
                      </TableHead>
                      <TableHead className="hidden w-32 py-3 @3xl/main:table-cell">
                        Created
                      </TableHead>
                      <TableHead className="w-12 sm:w-14">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {bucket.files.map((file: FileListEntry) => (
                      <FileRow
                        key={file.id}
                        file={file}
                        userId={userId}
                        userRole={userRole}
                        folderPaths={folderPaths}
                        onSuccess={handleSuccess}
                        isSelected={selectedIds.has(file.id)}
                        onSelectChange={(checked) =>
                          handleSelectChange(file.id, checked)
                        }
                        viewMode="list"
                      />
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : (
              <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-3 sm:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] sm:gap-4">
                {bucket.files.map((file: FileListEntry) => (
                  <FileRow
                    key={file.id}
                    file={file}
                    userId={userId}
                    userRole={userRole}
                    folderPaths={folderPaths}
                    onSuccess={handleSuccess}
                    isSelected={selectedIds.has(file.id)}
                    onSelectChange={(checked) =>
                      handleSelectChange(file.id, checked)
                    }
                    viewMode="grid"
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}

      <UploadDialog
        isOpen={isUploadOpen}
        onOpenChange={setIsUploadOpen}
        currentFolderPath={currentFolderPath}
        onSuccess={handleSuccess}
      />

      {/* Floating Selection Toolbar */}
      {selectedIds.size > 0 && (
        <div
          role="toolbar"
          aria-label="Selection actions"
          className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-40 flex w-max max-w-[calc(100vw-1rem)] -translate-x-1/2 items-center gap-2 rounded-full border bg-background/90 py-1.5 pr-1.5 pl-4 shadow-lg backdrop-blur-md animate-in fade-in-0 slide-in-from-bottom-4 duration-300 sm:bottom-6 sm:gap-3 sm:py-2 sm:pr-2 sm:pl-5 dark:bg-card/90"
        >
          <span
            className="text-sm font-medium whitespace-nowrap text-foreground tabular-nums"
            aria-live="polite"
          >
            {selectedIds.size}
            <span className="hidden sm:inline">
              {" "}
              {selectedIds.size === 1 ? "file" : "files"}
            </span>{" "}
            selected
          </span>
          <div className="h-4 w-px shrink-0 bg-border" />
          <div className="flex items-center gap-1 sm:gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={clearSelection}
              disabled={isDownloading || isDeleting}
              className="h-10 cursor-pointer rounded-full px-3 text-xs sm:h-8"
            >
              Cancel
            </Button>
            {manageableSelectedIds.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => setIsDeleteOpen(true)}
                disabled={isDownloading || isDeleting}
                aria-label="Move selected files to Recycle Bin"
                className="h-10 cursor-pointer gap-1.5 rounded-full border-destructive/40 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8 sm:px-4"
              >
                <Trash2 className="size-3.5" />
                <span className="hidden sm:inline">Delete</span>
              </Button>
            )}
            <Button
              variant="default"
              size="sm"
              onClick={handleBulkDownload}
              disabled={isDownloading || isDeleting}
              aria-label="Download selected files"
              className="h-10 cursor-pointer gap-1.5 rounded-full px-3 text-xs sm:h-8 sm:px-4"
            >
              {isDownloading ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" />
                  <span className="hidden sm:inline">Preparing…</span>
                </>
              ) : (
                <>
                  <Download className="size-3.5" />
                  <span className="hidden sm:inline">Download</span>
                </>
              )}
            </Button>
          </div>
        </div>
      )}

      {/* Bulk Delete Confirmation */}
      <AlertDialog open={isDeleteOpen} onOpenChange={setIsDeleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Move {manageableSelectedIds.length}{" "}
              {manageableSelectedIds.length === 1 ? "file" : "files"} to Recycle
              Bin?
            </AlertDialogTitle>
            <AlertDialogDescription>
              The selected{" "}
              {manageableSelectedIds.length === 1 ? "file" : "files"} will be
              moved to the Recycle Bin. You can restore{" "}
              {manageableSelectedIds.length === 1 ? "it" : "them"} within 30 days
              before permanent deletion. Read-only files and files you
              don&apos;t own will be skipped.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                handleBulkDelete();
              }}
              disabled={isDeleting}
            >
              {isDeleting ? "Deleting..." : "Move to Recycle Bin"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
