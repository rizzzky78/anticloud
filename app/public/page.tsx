import Link from "next/link";
import { Globe, KeyRound } from "lucide-react";
import { api, call } from "@/lib/api/client";
import { toFilePage } from "@/lib/api/types";
import { formatBytes, formatDate } from "@/lib/format";
import { getFileIcon } from "@/components/file-list-types";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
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

  /** `view=public` lists as an anonymous visitor even when the forwarded cookie is signed in. */
  const listing = await call(
    api.GET("/api/files", {
      params: {
        query: {
          view: "public",
          pageSize: PAGE_SIZE,
          offset: (currentPage - 1) * PAGE_SIZE,
          sort: "date",
        },
      },
    }),
  );
  /** The public view always answers with buckets; the `{ files }` shape is the trash view's. */
  if (!("buckets" in listing)) throw new Error("GET /api/files answered without buckets");
  const { buckets } = toFilePage(listing);
  const files = buckets.flatMap((b) => b.files);
  const hasNextPage = files.length === PAGE_SIZE;

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 sm:gap-6">
      <PageHeader
        icon={<Globe />}
        title="Public files"
        description="Files anyone can open without signing in."
      />

      {files.length === 0 ? (
        <EmptyState
          title="No public files"
          description="Nothing has been shared publicly yet."
        />
      ) : (
        <div className="overflow-hidden rounded-xl border bg-background">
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
                const Icon = getFileIcon(file.mimeType);
                return (
                  <TableRow key={file.id}>
                    <TableCell>
                      <Link
                        href={`/public/${file.id}`}
                        className="-my-2 flex min-h-11 min-w-0 items-center gap-2 rounded-sm py-2 font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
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
                    <TableCell className="hidden truncate font-mono text-xs text-muted-foreground sm:table-cell" title={file.folderPath}>
                      {file.folderPath}
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap text-muted-foreground tabular-nums">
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
