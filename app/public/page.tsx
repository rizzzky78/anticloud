import Link from "next/link";
import { Globe, KeyRound } from "lucide-react";
import { listFilesGrouped } from "@/lib/file-list";
import { formatBytes, formatDate } from "@/lib/format";
import { getFileIcon } from "@/components/file-list-types";
import { EmptyState } from "@/components/empty-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious,
} from "@/components/ui/pagination";

const PAGE_SIZE = 50;

interface PageProps {
  searchParams: Promise<{ page?: string }>;
}

/**
 * Anonymous file browser: every live PUBLIC file (not mention-restricted),
 * newest first. Always the anonymous view, even for signed-in visitors.
 * Password-protected files are listed but unlock on their own page.
 */
export default async function PublicFilesPage({ searchParams }: PageProps) {
  const { page = "1" } = await searchParams;
  const currentPage = Math.max(1, parseInt(page, 10) || 1);

  const buckets = await listFilesGrouped(null, {
    pageSize: PAGE_SIZE,
    offset: (currentPage - 1) * PAGE_SIZE,
    sort: "date",
  });
  const files = buckets.flatMap((b) => b.files);
  const hasNextPage = files.length === PAGE_SIZE;

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
      <div className="flex items-center gap-2">
        <Globe className="size-5 text-muted-foreground" />
        <h1 className="text-lg font-semibold">Public files</h1>
      </div>

      {files.length === 0 ? (
        <EmptyState
          title="No public files"
          description="Nothing has been shared publicly yet."
        />
      ) : (
        <div className="rounded-lg border bg-background">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead className="hidden sm:table-cell">Folder</TableHead>
                <TableHead className="text-right">Size</TableHead>
                <TableHead className="hidden md:table-cell text-right">Uploaded</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {files.map((file) => {
                const Icon = getFileIcon(file.mimeType);
                return (
                  <TableRow key={file.id}>
                    <TableCell className="max-w-0 w-full">
                      <Link
                        href={`/public/${file.id}`}
                        className="flex min-w-0 items-center gap-2 font-medium hover:underline"
                      >
                        <Icon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="truncate">{file.displayName}</span>
                        {file.hasPassword && (
                          <KeyRound
                            className="size-3.5 shrink-0 text-muted-foreground"
                            aria-label="Password protected"
                          />
                        )}
                      </Link>
                    </TableCell>
                    <TableCell className="hidden sm:table-cell text-muted-foreground">
                      {file.folderPath}
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground whitespace-nowrap">
                      {formatBytes(file.size)}
                    </TableCell>
                    <TableCell className="hidden md:table-cell text-right text-muted-foreground whitespace-nowrap">
                      {formatDate(file.createdAt)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      {(currentPage > 1 || hasNextPage) && (
        <Pagination>
          <PaginationContent>
            {currentPage > 1 && (
              <PaginationItem>
                <PaginationPrevious href={`/public?page=${currentPage - 1}`} />
              </PaginationItem>
            )}
            {hasNextPage && (
              <PaginationItem>
                <PaginationNext href={`/public?page=${currentPage + 1}`} />
              </PaginationItem>
            )}
          </PaginationContent>
        </Pagination>
      )}
    </div>
  );
}
