"use client";

import { useEffect, useMemo, useRef, useState } from "react";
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
  CalendarDays,
  Trash2,
  Loader2,
  Keyboard,
} from "lucide-react";
import type { FileBucket, FileListEntry } from "@/lib/api/types";
import { FileRow } from "@/components/file-row";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import { useRouter, useSearchParams } from "next/navigation";
import { UploadDialog } from "@/components/upload-dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { useJobs } from "@/components/jobs-context";
import { bulkSoftDeleteFiles } from "@/actions/file-config";
import { errorMessage, unwrap } from "@/lib/result";
import { formatBytes } from "@/lib/format";
import { saveItemsAsZip } from "@/lib/image-tools/save";
import { toast } from "sonner";
import { useInfiniteList, type PageResult } from "@/hooks/use-infinite-list";
import { LoadMore } from "@/components/load-more";
import { FileRowsSkeleton } from "@/components/loading-rows";
import { useViewPreferences } from "@/lib/view-preferences";
import { AppFileViewer, usePreviewParam } from "@/components/file-viewer";
import { RenameDialog } from "@/components/rename-dialog";
import { FileListShortcutsDialog } from "@/components/file-list-shortcuts";
import { useFileSelection } from "@/hooks/use-file-selection";
import { useMounted } from "@/hooks/use-client-value";
import { localDateGroup } from "@/lib/date-groups";
import { folderHref } from "@/lib/paths";

interface FileListProps {
  buckets?: FileBucket[];
  subfolders?: string[];
  folderPaths?: string[];
  userId?: string;
  userRole?: string;
  currentFolderPath?: string;
  /** Whether this person may add files to the open folder. */
  canUpload?: boolean;
  files?: FileListEntry[];
  /** Header label override (e.g. "Starred"); defaults to the folder name. */
  title?: string;
  /** Cursor for the page after the server-rendered one; null/undefined = last page. */
  nextCursor?: string | null;
  /** `GET /api/files?...` URL (without `cursor`) that serves further pages. */
  pageUrl?: string;
  /** Unstarred files leave the list (the Starred page). */
  starredOnly?: boolean;
  /** The public browser: read-only, no account needed, links stay under `/public`. */
  publicView?: boolean;
}

/** A loaded row plus the section it is shown under. */
type ListedFile = FileListEntry & { groupKey: string; groupLabel: string };

const SEARCH_GROUP = "results";
const NO_BUCKETS: FileBucket[] = [];
/** Server limits: bulkSoftDeleteFiles (per call) and /api/files/bulk-download. */
const BULK_DELETE_CHUNK = 200;
const BULK_DOWNLOAD_MAX = 1000;
/** A public selection is zipped in the tab's memory; same size as the server's direct ZIP. */
const PUBLIC_DOWNLOAD_MAX_BYTES = 500 * 1024 * 1024;

function flattenBuckets(buckets: FileBucket[]): ListedFile[] {
  return buckets.flatMap((b) =>
    b.files.map((f) => ({ ...f, groupKey: b.key, groupLabel: b.label })),
  );
}

function flattenResults(results: FileListEntry[]): ListedFile[] {
  return results.map((f) => ({ ...f, groupKey: SEARCH_GROUP, groupLabel: "Search Results" }));
}

/** Accepts `{ buckets }` (folder/starred/recent views) or `{ results }` (search). */
function parseFilePage(json: unknown): PageResult<ListedFile> {
  const data = (json ?? {}) as {
    buckets?: FileBucket[];
    results?: FileListEntry[];
    nextCursor?: string | null;
  };
  return {
    items: data.buckets
      ? flattenBuckets(data.buckets)
      : flattenResults(data.results ?? []),
    nextCursor: data.nextCursor ?? null,
  };
}

export function FileList({
  buckets: propBuckets = NO_BUCKETS,
  subfolders = [],
  folderPaths = [],
  userId = "",
  userRole = "",
  currentFolderPath = "",
  canUpload = true,
  files,
  title,
  nextCursor = null,
  pageUrl,
  starredOnly = false,
  publicView = false,
}: FileListProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const mounted = useMounted();
  const more = useInfiniteList<ListedFile>({
    url: pageUrl ?? null,
    initialCursor: nextCursor,
    resetToken: files ?? propBuckets,
    parse: parseFilePage,
  });
  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<FileListEntry | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const { viewMode, setViewMode, groupByDate, setGroupByDate } = useViewPreferences();
  // Saved layout is applied after hydration; the server renders the defaults.
  useEffect(() => {
    void useViewPreferences.persist.rehydrate();
  }, []);
  const { addJob } = useJobs();
  const viewer = usePreviewParam();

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

  /**
   * The bulk endpoint needs an account, so the browser fetches the files and builds the ZIP.
   * Each one goes through the same access, password and antivirus checks as a single download.
   */
  const handlePublicDownload = async () => {
    const chosen = ordered.filter((f) => selectedIds.has(f.id));
    if (chosen.reduce((total, f) => total + Number(f.size), 0) > PUBLIC_DOWNLOAD_MAX_BYTES) {
      toast.error(
        `Select at most ${formatBytes(String(PUBLIC_DOWNLOAD_MAX_BYTES))} to download at once`,
      );
      return;
    }
    setIsDownloading(true);
    const toastId = toast.loading(
      `Preparing ${chosen.length} ${chosen.length === 1 ? "file" : "files"}...`,
    );
    try {
      const skipped = await saveItemsAsZip(
        chosen.map((f) => ({
          relativeDir: "",
          name: f.displayName,
          lastModified: new Date(f.createdAt),
          read: async () => {
            if (f.locked || f.contentBlocked) return null;
            const res = await fetch(`/api/files/${f.id}?download=1`);
            return res.ok ? res : null;
          },
        })),
        "public-files.zip",
      );
      const reason = "Password-protected or unavailable files can't be included.";
      if (skipped === chosen.length) {
        toast.error("None of the selected files could be downloaded", { id: toastId, description: reason });
        return;
      }
      if (skipped > 0) {
        toast.warning(`Download ready, ${skipped} left out`, { id: toastId, description: reason });
      } else {
        toast.success("Download ready", { id: toastId });
      }
      clearSelection();
    } catch (err) {
      console.error("[file-list] public download failed:", err);
      toast.error("Failed to download files", { id: toastId });
    } finally {
      setIsDownloading(false);
    }
  };

  const handleBulkDownload = async () => {
    if (selectedIds.size === 0) return;
    if (selectedIds.size > BULK_DOWNLOAD_MAX) {
      toast.error(
        `Select at most ${BULK_DOWNLOAD_MAX.toLocaleString()} files to download at once`,
      );
      return;
    }
    if (publicView) return handlePublicDownload();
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
        toast.success("Download ready", { id: toastId });
        clearSelection();
      }
    } catch (err) {
      toast.error(errorMessage(err, "Failed to download files"), { id: toastId });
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
      // The action accepts 200 ids per call; "select all loaded" can exceed that.
      const deleted: string[] = [];
      const failed: { fileId: string; reason: string }[] = [];
      for (let i = 0; i < manageableSelectedIds.length; i += BULK_DELETE_CHUNK) {
        const res = unwrap(await bulkSoftDeleteFiles({
          fileIds: manageableSelectedIds.slice(i, i + BULK_DELETE_CHUNK),
        }));
        deleted.push(...res.deleted);
        failed.push(...res.failed);
      }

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
    } catch (err) {
      toast.error(errorMessage(err, "Failed to delete files"), { id: toastId });
      // Earlier chunks may have succeeded.
      router.refresh();
    } finally {
      setIsDeleting(false);
    }
  };

  const getFolderName = (path: string) => {
    const segments = path.split("/").filter(Boolean);
    return segments[segments.length - 1] || path;
  };

  // Server-rendered first page + pages loaded since, de-duplicated by id
  // (keyset pages can overlap when rows change between loads), regrouped in
  // order so a date section split across pages renders as one section.
  const { loaded, buckets: dateBuckets } = useMemo(() => {
    const first = files ? flattenResults(files) : flattenBuckets(propBuckets);
    const seen = new Set<string>();
    const loaded: ListedFile[] = [];
    for (const f of [...first, ...more.items]) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      loaded.push(f);
    }
    const groups = new Map<string, FileBucket>();
    for (const f of loaded) {
      const server = { key: f.groupKey, label: f.groupLabel };
      const { key, label } = mounted ? localDateGroup(f.createdAt, server) : server;
      let group = groups.get(key);
      if (!group) {
        group = { key, label, files: [] };
        groups.set(key, group);
      }
      group.files.push(f);
    }
    return { loaded, buckets: Array.from(groups.values()) };
  }, [files, propBuckets, more.items, mounted]);

  // Merged: one section instead of one per date, for folders whose few files
  // would otherwise be spread over many near-empty sections.
  const canMerge = dateBuckets.length > 1;
  const buckets =
    canMerge && !groupByDate
      ? [{ key: "all", label: "All files", files: loaded }]
      : dateBuckets;

  const hasContent = loaded.length > 0 || subfolders.length > 0;
  /** Display order: what arrow keys, Shift ranges and the viewer walk through. */
  const ordered = buckets.flatMap((b) => b.files);

  const {
    selectedIds,
    setSelectedIds,
    clearSelection,
    toggle,
    focusedId,
    setFocusedId,
    onItemClick,
    onItemDoubleClick,
  } = useFileSelection({
    ids: ordered.map((f) => f.id),
    containerRef,
    viewMode,
    onOpen: (id) => viewer.open(id),
    onDelete: () => {
      if (manageableSelectedIds.length > 0) setIsDeleteOpen(true);
      else toast.error("None of the selected files can be deleted by you");
    },
    onRename: (id) => {
      const file = fileById.get(id);
      if (!file) return;
      if (!canChange(file)) {
        toast.error(`You can't rename "${file.displayName}"`);
        return;
      }
      setRenameTarget(file);
    },
    onUpload: () => {
      if (canUpload) setIsUploadOpen(true);
    },
    onHelp: () => setIsShortcutsOpen(true),
  });
  const tabStopId =
    focusedId && ordered.some((f) => f.id === focusedId) ? focusedId : ordered[0]?.id;

  const selectAllLoaded = () => {
    setSelectedIds(new Set(loaded.map((f) => f.id)));
  };

  /** The server resolves `canManage`; a read-only file only yields to a superadmin. */
  const canChange = (file: FileListEntry) =>
    file.canManage && (!file.isReadOnly || userRole === "SUPERADMIN");

  /**
   * Selection stays open so bulk download works on any viewable file, but Delete only ever
   * targets the files the server would let this user delete.
   */
  const fileById = new Map<string, FileListEntry>(loaded.map((f) => [f.id, f]));
  const manageableSelectedIds = Array.from(selectedIds).filter((id) => {
    const file = fileById.get(id);
    return file ? canChange(file) : false;
  });

  const handleSuccess = () => {
    router.refresh();
  };
  const onStarChange = starredOnly ? handleSuccess : undefined;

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
          description={
            canUpload
              ? "Upload a file or create a folder to get started."
              : publicView
                ? "Nothing in this folder is shared publicly."
                : "You can view this folder, but not add files to it."
          }
        >
          {canUpload && (
            <Button onClick={() => setIsUploadOpen(true)} className="mt-4 gap-2">
              <UploadCloud className="size-4" /> Upload File
            </Button>
          )}
        </EmptyState>

        {canUpload && (
          <UploadDialog
            isOpen={isUploadOpen}
            onOpenChange={setIsUploadOpen}
            currentFolderPath={currentFolderPath}
          />
        )}
        <FileListShortcutsDialog
          open={isShortcutsOpen}
          onOpenChange={setIsShortcutsOpen}
          readOnly={publicView}
        />
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      onClick={(e) => {
        // A click on blank space clears the selection, like a desktop file
        // manager. Clicks from portaled dialogs bubble here too: ignore them.
        const target = e.target as Element;
        if (
          e.currentTarget.contains(target) &&
          !target.closest("[data-file-id], a, button, input, [role='toolbar']")
        ) {
          clearSelection();
        }
      }}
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
          aria-label="Display options"
          className="flex shrink-0 items-center gap-1 rounded-full bg-muted p-1"
        >
          {canMerge && (
            <>
              <Button
                variant={groupByDate ? "default" : "ghost"}
                size="icon-sm"
                onClick={() => setGroupByDate(!groupByDate)}
                className="size-9 cursor-pointer rounded-full md:size-8"
                title={groupByDate ? "Merge date sections" : "Group by date"}
                aria-label="Group by date"
                aria-pressed={groupByDate}
              >
                <CalendarDays className="size-4" />
              </Button>
              <span aria-hidden className="mx-0.5 h-5 w-px bg-border" />
            </>
          )}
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
          <span aria-hidden className="mx-0.5 hidden h-5 w-px bg-border pointer-fine:block" />
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={() => setIsShortcutsOpen(true)}
            className="hidden size-8 cursor-pointer rounded-full pointer-fine:inline-flex"
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
          >
            <Keyboard className="size-4" />
          </Button>
        </div>
      </div>

      {/* Folders Section */}
      {subfolders.length > 0 && (
        <div className="flex flex-col gap-3">
          <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            Folders
          </h2>
          {/* The 4px inset keeps card shadows and focus rings clear of the clipping edge. */}
          <ScrollArea className="-m-1 max-h-56">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] gap-2 p-1 sm:gap-3">
            {subfolders.map((path) => {
              const folderName = getFolderName(path);
              return (
                <Link
                  key={path}
                  href={folderHref(path, searchParams, publicView ? "/public" : "/files")}
                  className="flex min-h-12 min-w-0 items-center gap-3 rounded-xl border bg-card p-2.5 shadow-xs transition-colors outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50 active:bg-muted/60 sm:p-3"
                >
                  <div className="shrink-0 rounded border border-border/50 bg-muted p-2 text-muted-foreground">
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
          </ScrollArea>
        </div>
      )}

      {/* Files Section */}
      {loaded.length > 0 && (
      <ScrollArea className="-m-1 max-h-[70dvh]">
      <div className="flex flex-col gap-5 p-1 sm:gap-6">
      {buckets.map((bucket) => {
        if (bucket.files.length === 0) return null;
        return (
          <div key={bucket.key} className="flex flex-col gap-3">
            <h2 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
              {bucket.key === SEARCH_GROUP
                ? `${bucket.label} (${bucket.files.length.toLocaleString()}${more.hasMore ? "+" : ""})`
                : bucket.label}
            </h2>
            {viewMode === "list" ? (
              /* `clip`, not `hidden`: a scroll container here would unstick the header. */
              <div className="overflow-clip rounded-xl border bg-card shadow-xs">
                <Table className="table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-11 py-0 pr-0 pl-1 sm:w-12 sm:pl-2">
                        <div className="flex size-10 items-center justify-center">
                        <Checkbox
                          checked={
                            bucket.files.length > 0 &&
                            bucket.files.every((f) =>
                              selectedIds.has(f.id),
                            )
                          }
                          onCheckedChange={(checked) =>
                            handleSelectAll(bucket.files, !!checked)
                          }
                          aria-label="Select all loaded files in this section"
                          title="Select all loaded files in this section"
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
                      <TableHead className="hidden w-40 py-3 @3xl/main:table-cell">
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
                        onSelectChange={(checked) => toggle(file.id, checked)}
                        viewMode="list"
                        onItemClick={(e) => onItemClick(file.id, e)}
                        onItemDoubleClick={() => onItemDoubleClick(file.id)}
                        isTabStop={file.id === tabStopId}
                        onItemFocus={() => setFocusedId(file.id)}
                        onStarChange={onStarChange}
                        publicView={publicView}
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
                    onSelectChange={(checked) => toggle(file.id, checked)}
                    viewMode="grid"
                    onItemClick={(e) => onItemClick(file.id, e)}
                    onItemDoubleClick={() => onItemDoubleClick(file.id)}
                    isTabStop={file.id === tabStopId}
                    onItemFocus={() => setFocusedId(file.id)}
                    onStarChange={onStarChange}
                    publicView={publicView}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}

      {/* End-of-list note only once something was paged in. */}
      {pageUrl && (more.hasMore || more.items.length > 0) && (
        <LoadMore
          hasMore={more.hasMore}
          status={more.status}
          error={more.error}
          onLoadMore={more.loadMore}
          loadedCount={loaded.length}
          skeleton={<FileRowsSkeleton rows={viewMode === "grid" ? 4 : 3} view={viewMode} />}
        />
      )}
      </div>
      </ScrollArea>
      )}

      <AppFileViewer
        files={ordered}
        viewer={viewer}
        onReachEnd={more.hasMore ? more.loadMore : undefined}
        publicView={publicView}
      />

      {canUpload && (
        <UploadDialog
          isOpen={isUploadOpen}
          onOpenChange={setIsUploadOpen}
          currentFolderPath={currentFolderPath}
        />
      )}

      <FileListShortcutsDialog
        open={isShortcutsOpen}
        onOpenChange={setIsShortcutsOpen}
        readOnly={publicView}
      />

      {renameTarget && (
        <RenameDialog
          isOpen
          onOpenChange={(open) => !open && setRenameTarget(null)}
          fileId={renameTarget.id}
          currentName={renameTarget.displayName}
          onSuccess={handleSuccess}
        />
      )}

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
            {more.hasMore && (
              <span className="hidden text-muted-foreground sm:inline">
                {" "}
                of {loaded.length.toLocaleString()} loaded
              </span>
            )}
          </span>
          <div className="h-4 w-px shrink-0 bg-border" />
          <div className="flex items-center gap-1 sm:gap-2">
            {selectedIds.size < loaded.length && (
              <Button
                variant="ghost"
                size="sm"
                onClick={selectAllLoaded}
                disabled={isDownloading || isDeleting}
                title={
                  more.hasMore
                    ? "Selects the files loaded so far; scroll to load more"
                    : "Select every file in this list"
                }
                className="h-10 cursor-pointer rounded-full px-3 text-xs sm:h-8"
              >
                {more.hasMore ? "Select all loaded" : "Select all"}
              </Button>
            )}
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
              {manageableSelectedIds.length === 1 ? "it" : "them"}{" "}
              within 30 days before permanent deletion.
              {manageableSelectedIds.length < selectedIds.size &&
                " Read-only files and files you do not manage are skipped."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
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
