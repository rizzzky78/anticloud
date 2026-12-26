"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  Search,
  RotateCcw,
  Loader2,
  FileIcon,
  Trash2,
  Clock,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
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
import { recoverFile } from "@/actions/file-config";
import { errorMessage, unwrap } from "@/lib/result";
import { PermanentDeleteButton } from "@/components/permanent-delete-button";
import { formatBytes, formatDate } from "@/lib/format";
import { uniqueById, useInfiniteList, type PageResult } from "@/hooks/use-infinite-list";
import { LoadMore } from "@/components/load-more";

interface DeletedFileItem {
  id: string;
  displayName: string;
  mimeType: string;
  size: string;
  deletedAt: string;
  owner: { name: string; email: string } | null;
}

interface RecycleBinClientProps {
  initialFiles: DeletedFileItem[];
  /** Cursor for the page after `initialFiles`; null on the last page. */
  initialCursor?: string | null;
}

function parsePage(json: unknown): PageResult<DeletedFileItem> {
  const data = (json ?? {}) as { files?: DeletedFileItem[]; nextCursor?: string | null };
  return { items: data.files ?? [], nextCursor: data.nextCursor ?? null };
}

/** Time left in the 30-day recycle window. */
function getRemainingTime(deletedAtStr: string) {
  const GRACE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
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

export function RecycleBinClient({ initialFiles, initialCursor = null }: RecycleBinClientProps) {
  const router = useRouter();
  const more = useInfiniteList<DeletedFileItem>({
    url: "/api/v1/admin/recycle-bin",
    initialCursor,
    resetToken: initialFiles,
    parse: parsePage,
  });
  // Rows restored/purged here vanish at once, before the refresh lands.
  const [removedIds, setRemovedIds] = useState<Set<string>>(() => new Set());
  const removeFile = (id: string) => setRemovedIds((prev) => new Set(prev).add(id));
  const files = useMemo(
    () => uniqueById([...initialFiles, ...more.items]).filter((f) => !removedIds.has(f.id)),
    [initialFiles, more.items, removedIds],
  );
  const [searchTerm, setSearchTerm] = useState("");
  const [isPending, startTransition] = useTransition();

  // Filter files by search term
  const filteredFiles = files.filter((f) =>
    f.displayName.toLowerCase().includes(searchTerm.toLowerCase()),
  );

  const handleRestore = (fileId: string, displayName: string) => {
    startTransition(async () => {
      try {
        unwrap(await recoverFile({ fileId }));

        removeFile(fileId);
        toast.success(`Successfully restored "${displayName}"`);
        router.refresh();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to restore file"));
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="relative flex w-full max-w-sm items-center">
        <Search className="absolute left-3 size-4 text-muted-foreground" />
        <Input
          placeholder="Search deleted files…"
          aria-label="Search deleted files"
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className="pl-9 border-0"
        />
      </div>

      <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
        <CardContent className="p-0">
          <ScrollArea className="max-h-[min(36rem,65dvh)]">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead>File name</TableHead>
                <TableHead className="hidden w-24 sm:table-cell">Size</TableHead>
                <TableHead className="hidden w-36 @5xl/main:table-cell">Deleted</TableHead>
                <TableHead className="hidden w-36 md:table-cell">Time left</TableHead>
                <TableHead className="hidden w-48 @3xl/main:table-cell">Owner</TableHead>
                <TableHead className="w-28 text-right sm:w-52">
                  <span className="sr-only sm:not-sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredFiles.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={6}
                    className="h-32 pt-8 text-center text-muted-foreground"
                  >
                    <div className="flex flex-col items-center justify-center space-y-1">
                      <Trash2 className="size-8 text-muted-foreground/30 stroke-[1.5]" />
                      <span className="text-sm font-medium">
                        {searchTerm ? "No matching deleted files" : "Recycle bin is empty"}
                      </span>
                      <span className="text-xs text-muted-foreground/80">
                        {!searchTerm
                          ? "No soft-deleted files were found."
                          : more.hasMore
                            ? "Only the files loaded so far were searched."
                            : "Try another file name."}
                      </span>
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                filteredFiles.map((file) => {
                  const remaining = getRemainingTime(file.deletedAt);
                  return (
                    <TableRow key={file.id}>
                      <TableCell className="font-medium">
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="hidden shrink-0 rounded border border-border/40 bg-muted/60 p-2 sm:block">
                            <FileIcon className="size-4 text-muted-foreground" />
                          </div>
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate" title={file.displayName}>
                              {file.displayName}
                            </span>
                            <span className="truncate font-mono text-xs font-normal text-muted-foreground">
                              {file.mimeType}
                            </span>
                            <span className="truncate text-xs font-normal text-muted-foreground @3xl/main:hidden">
                              {file.owner ? file.owner.name : "Unowned"}
                              <span className="md:hidden">
                                {" "}· {formatBytes(file.size)} · {remaining.text}
                              </span>
                            </span>
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className="hidden text-sm sm:table-cell">
                        {formatBytes(file.size)}
                      </TableCell>
                      <TableCell className="hidden text-sm text-muted-foreground @5xl/main:table-cell">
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
                      <TableCell className="hidden text-sm text-muted-foreground @3xl/main:table-cell">
                        {file.owner ? (
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate text-xs font-medium text-foreground">
                              {file.owner.name}
                            </span>
                            <span className="truncate text-xs">
                              {file.owner.email}
                            </span>
                          </div>
                        ) : (
                          <span className="italic text-xs">
                            System / Unowned
                          </span>
                        )}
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
                          {isPending ? (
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
          {(more.hasMore || more.items.length > 0) && (
            <LoadMore
              hasMore={more.hasMore}
              status={more.status}
              error={more.error}
              onLoadMore={more.loadMore}
              loadedCount={files.length}
            />
          )}
          </ScrollArea>
        </CardContent>
      </Card>
    </div>
  );
}
