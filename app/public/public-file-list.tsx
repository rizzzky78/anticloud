"use client";

import Link from "next/link";
import { KeyRound } from "lucide-react";
import type { FileBucket, FileListEntry } from "@/lib/api/types";
import { LocalDate } from "@/components/relative-date";
import { formatBytes } from "@/lib/format";
import { MimeIcon } from "@/components/file-list-types";
import { LoadMore } from "@/components/load-more";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { uniqueById, useInfiniteList, type PageResult } from "@/hooks/use-infinite-list";

interface PublicFileListProps {
  initialFiles: FileListEntry[];
  /** Cursor for the page after `initialFiles`; null on the last page. */
  initialCursor: string | null;
  /** Listing URL (without `cursor`) that serves further pages. */
  pageUrl: string;
}

function parsePage(json: unknown): PageResult<FileListEntry> {
  const data = (json ?? {}) as { buckets?: FileBucket[]; nextCursor?: string | null };
  return {
    items: (data.buckets ?? []).flatMap((b) => b.files),
    nextCursor: data.nextCursor ?? null,
  };
}

/** Table of public files; older ones load as it is scrolled. */
export function PublicFileList({ initialFiles, initialCursor, pageUrl }: PublicFileListProps) {
  const more = useInfiniteList<FileListEntry>({
    url: pageUrl,
    initialCursor,
    resetToken: initialFiles,
    parse: parsePage,
  });
  const files = uniqueById([...initialFiles, ...more.items]);

  return (
    <div className="overflow-hidden rounded-xl border bg-background">
      <ScrollArea className="max-h-[70dvh]">
      <Table className="table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead className="hidden w-48 sm:table-cell">Folder</TableHead>
            <TableHead className="w-24 text-right">Size</TableHead>
            <TableHead className="hidden w-32 text-right md:table-cell">Uploaded</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {files.map((file) => {
            return (
              <TableRow key={file.id}>
                <TableCell>
                  <Link
                    href={`/public/${file.id}`}
                    className="-my-2 flex min-h-11 min-w-0 items-center gap-2 rounded-sm py-2 font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    <MimeIcon mimeType={file.mimeType} className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{file.displayName}</span>
                    {file.hasPassword && (
                      <KeyRound
                        className="size-3.5 shrink-0 text-muted-foreground"
                        aria-label="Password protected"
                      />
                    )}
                  </Link>
                </TableCell>
                <TableCell className="hidden truncate font-mono text-xs text-muted-foreground sm:table-cell" title={file.folderPath}>
                  {file.folderPath}
                </TableCell>
                <TableCell className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
                  {formatBytes(file.size)}
                </TableCell>
                <TableCell className="hidden md:table-cell text-right text-muted-foreground whitespace-nowrap">
                  <LocalDate iso={file.createdAt} />
                </TableCell>
              </TableRow>
            );
          })}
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
    </div>
  );
}
