"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Search, RotateCcw, Loader2, Trash2, Clock } from "lucide-react";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { restoreFile } from "@/actions/file-config";
import { unwrap } from "@/lib/result";
import { PermanentDeleteButton } from "@/components/permanent-delete-button";
import { getFileIcon } from "@/components/file-list-types";
import { formatBytes, formatDate } from "@/lib/format";
import type { components } from "@/lib/api/schema";
import { useInfiniteList, type PageResult } from "@/hooks/use-infinite-list";
import { LoadMore } from "@/components/load-more";
import { TableCardSkeleton } from "@/components/loading-rows";

type DeletedFileEntry = components["schemas"]["DeletedFileEntry"];
type DeletedFilePage = components["schemas"]["DeletedFilePage"];

interface TrashClientProps {
  initialFiles: DeletedFileEntry[];
  /** Cursor for the page after `initialFiles`; null on the last page. */
  initialCursor: string | null;
}

function parseTrashPage(json: unknown): PageResult<DeletedFileEntry> {
  const data = (json ?? {}) as Partial<DeletedFilePage>;
  return { items: data.files ?? [], nextCursor: data.nextCursor ?? null };
}

const GRACE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function getRemainingTime(deletedAtStr: string) {
  const deletedTime = new Date(deletedAtStr).getTime();
  const remainingMs = GRACE_WINDOW_MS - (Date.now() - deletedTime);

  if (remainingMs <= 0) {
    return { text: "Expired", variant: "destructive" as const };
  }

  const days = Math.floor(remainingMs / (1000 * 60 * 60 * 24));
  if (days > 0) {
    return {
      text: `${days} ${days === 1 ? "day" : "days"} left`,
      variant: days < 7 ? ("destructive" as const) : ("secondary" as const),
    };
  }

  const hours = Math.floor(remainingMs / (1000 * 60 * 60));
  if (hours > 0) {
    return {
      text: `${hours} ${hours === 1 ? "hour" : "hours"} left`,
      variant: "destructive" as const,
    };
  }

  return { text: "< 1 hour left", variant: "destructive" as const };
}

export function TrashClient({ initialFiles, initialCursor }: TrashClientProps) {
  const router = useRouter();
  const more = useInfiniteList<DeletedFileEntry>({
    url: "/api/files?view=trash",
    initialCursor,
    resetToken: initialFiles,
    parse: parseTrashPage,
  });
  // Rows restored/purged here vanish at once, before the refresh lands.
  const [removedIds, setRemovedIds] = useState<Set<string>>(() => new Set());
  const removeFile = (id: string) =>
    setRemovedIds((prev) => new Set(prev).add(id));
  const files = useMemo(() => {
    const seen = new Set<string>();
    return [...initialFiles, ...more.items].filter((f) => {
      if (seen.has(f.id) || removedIds.has(f.id)) return false;
      seen.add(f.id);
      return true;
    });
  }, [initialFiles, more.items, removedIds]);
  const [searchTerm, setSearchTerm] = useState("");
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  const filteredFiles = files.filter((f) =>
    f.displayName.toLowerCase().includes(searchTerm.toLowerCase()),
  );

  const handleRestore = (fileId: string, displayName: string) => {
    setRestoringId(fileId);
    startTransition(async () => {
      try {
        unwrap(await restoreFile({ fileId }));
        removeFile(fileId);
        toast.success(`Restored "${displayName}"`);
        router.refresh();
      } catch (err: any) {
        toast.error(err?.message || "Failed to restore file");
      } finally {
        setRestoringId(null);
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="relative flex w-full max-w-sm items-center">
        <Search className="absolute left-3 size-4 text-muted-foreground" />
        <Input
          placeholder={more.hasMore ? "Filter loaded files…" : "Search deleted files…"}
          aria-label={more.hasMore ? "Filter loaded deleted files" : "Search deleted files"}
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className="pl-9"
        />
      </div>

      <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
        <CardContent className="p-0">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead>File name</TableHead>
                <TableHead className="hidden w-24 sm:table-cell">Size</TableHead>
                <TableHead className="hidden w-36 @3xl/main:table-cell">Deleted</TableHead>
                <TableHead className="hidden w-36 md:table-cell">Time left</TableHead>
                <TableHead className="w-28 text-right sm:w-52">
                  <span className="sr-only sm:not-sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredFiles.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={5}
                    className="h-40 text-center text-muted-foreground"
                  >
                    <div className="flex flex-col items-center justify-center space-y-1">
                      <Trash2 className="size-8 text-muted-foreground/30 stroke-[1.5]" />
                      <span className="text-sm font-medium">
                        {searchTerm
                          ? "No matching deleted files"
                          : "Recycle bin is empty"}
                      </span>
                      <span className="text-xs text-muted-foreground/80">
                        Deleted files appear here for 30 days.
                      </span>
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                filteredFiles.map((file) => {
                  const remaining = getRemainingTime(file.deletedAt);
                  const FileIconComponent = getFileIcon(file.mimeType);
                  const isRestoring = restoringId === file.id;
                  return (
                    <TableRow key={file.id}>
                      <TableCell className="font-medium">
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="hidden shrink-0 rounded border border-border/40 bg-muted/60 p-2 sm:block">
                            <FileIconComponent className="size-4 text-muted-foreground" />
                          </div>
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate" title={file.displayName}>
                              {file.displayName}
                            </span>
                            <span className="truncate font-mono text-xs font-normal text-muted-foreground">
                              {file.folderPath}
                            </span>
                            <span className="truncate text-xs font-normal text-muted-foreground md:hidden">
                              {formatBytes(file.size)} · {remaining.text}
                            </span>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell text-sm">
                        {formatBytes(file.size)}
                      </TableCell>
                      <TableCell className="hidden text-sm text-muted-foreground @3xl/main:table-cell">
                        {formatDate(file.deletedAt)}
                      </TableCell>
                      <TableCell className="hidden md:table-cell">
                        <Badge
                          variant={remaining.variant}
                          className="gap-1 py-0.5 text-xs font-medium"
                        >
                          <Clock className="size-3" />
                          {remaining.text}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">
                        <div className="flex items-center justify-end gap-1">
                        <PermanentDeleteButton
                          fileId={file.id}
                          displayName={file.displayName}
                          onDeleted={removeFile}
                        />
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={() =>
                            handleRestore(file.id, file.displayName)
                          }
                          disabled={isPending}
                          aria-label={`Restore ${file.displayName}`}
                          className="h-10 min-w-10 cursor-pointer gap-1.5 border-primary/20 px-2.5 text-primary hover:bg-primary/5 hover:text-primary sm:h-8"
                        >
                          {isRestoring ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="size-3.5" />
                          )}
                          <span className="hidden sm:inline">Restore</span>
                        </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {(more.hasMore || more.items.length > 0) && (
        <LoadMore
          hasMore={more.hasMore}
          status={more.status}
          error={more.error}
          onLoadMore={more.loadMore}
          loadedCount={files.length}
          skeleton={
            <TableCardSkeleton
              rows={3}
              cols={["hidden w-24 sm:table-cell", "hidden w-36 @3xl/main:table-cell", "hidden w-36 md:table-cell"]}
            />
          }
        />
      )}
    </div>
  );
}
