"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Search,
  RotateCcw,
  ShieldCheck,
  ShieldAlert,
  ShieldQuestion,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { toast } from "sonner";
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
import { TableEmpty } from "@/components/table-empty";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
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
import { PermanentDeleteButton } from "@/components/permanent-delete-button";
import { deleteQuarantinedFile, releaseFile, rescanFailed, rescanFile } from "@/actions/scan";
import { LoadMore } from "@/components/load-more";
import { pageOf, uniqueById, useInfiniteList } from "@/hooks/use-infinite-list";
import { useSearchQuery } from "@/hooks/use-search-query";
import { listUrl, SEARCH_MAX_LENGTH } from "@/lib/list-query";
import { unwrap } from "@/lib/result";
import { formatBytes, formatDate, formatRelativeDate } from "@/lib/format";

interface QuarantineUser {
  name: string;
  email: string;
}

/** One flagged file, or one flagged older version of it, as the quarantine page serializes it. */
export interface QuarantinedFile {
  /** The file's id, or the version's for an older version. */
  id: string;
  fileId: string;
  /** Number of the flagged older version; null for the current content. */
  version: number | null;
  displayName: string;
  mimeType: string;
  size: string;
  scanStatus: "INFECTED" | "FAILED";
  scanSignature: string | null;
  scannedAt: string | null;
  scanEngine: string | null;
  inRecycleBin: boolean;
  owner: QuarantineUser | null;
  uploader: QuarantineUser | null;
}

const parsePage = pageOf<QuarantinedFile>("files");

/** One verdict on a file: a later scan of the same file is a new one. */
const verdictKey = (file: QuarantinedFile) => `${file.id}@${file.scannedAt}`;

interface QuarantineClientProps {
  /** Server-rendered first page of `query`, newest verdict first. */
  initialFiles: QuarantinedFile[];
  initialCursor?: string | null;
  /** Search the first page was rendered with. */
  query?: string;
  /** Every file and version whose scan failed, loaded here or not. */
  failedCount: number;
  /** False when CLAMAV_HOST is unset: rescans are disabled, release and delete still work. */
  scannerEnabled: boolean;
}

function UserCell({ user, fallback }: { user: QuarantineUser | null; fallback: string }) {
  if (!user) return <span className="text-xs italic">{fallback}</span>;
  return (
    <div className="flex min-w-0 flex-col">
      <span className="truncate text-xs font-medium text-foreground">{user.name}</span>
      <span className="truncate text-xs">{user.email}</span>
    </div>
  );
}

function StatusBadge({ status }: { status: QuarantinedFile["scanStatus"] }) {
  return status === "INFECTED" ? (
    <Badge variant="destructive" className="gap-1 py-0.5 text-xs font-medium">
      <ShieldAlert className="size-3" /> Infected
    </Badge>
  ) : (
    <Badge variant="outline" className="gap-1 py-0.5 text-xs font-medium">
      <ShieldQuestion className="size-3" /> Scan failed
    </Badge>
  );
}

export function QuarantineClient({
  initialFiles,
  initialCursor = null,
  query = "",
  failedCount,
  scannerEnabled,
}: QuarantineClientProps) {
  const router = useRouter();
  const { term, setTerm, isPending: isSearching } = useSearchQuery(query);
  const more = useInfiniteList<QuarantinedFile>({
    url: listUrl("/api/v1/admin/quarantine", query),
    initialCursor,
    resetToken: initialFiles,
    parse: parsePage,
  });
  /** Verdicts handled here vanish at once, before the refresh lands. */
  const [handled, setHandled] = useState<ReadonlySet<string>>(() => new Set());
  const files = useMemo(
    () => uniqueById([...initialFiles, ...more.items]).filter((f) => !handled.has(verdictKey(f))),
    [initialFiles, more.items, handled],
  );
  const [busyId, setBusyId] = useState<string | null>(null);
  const [releaseTarget, setReleaseTarget] = useState<QuarantinedFile | null>(null);
  const [isBulkPending, startBulk] = useTransition();
  const [isReleasePending, startRelease] = useTransition();

  const hide = (gone: QuarantinedFile[]) =>
    setHandled((prev) => new Set([...prev, ...gone.map(verdictKey)]));

  const handleRescan = async (file: QuarantinedFile) => {
    setBusyId(file.id);
    try {
      const { scanStatus } = unwrap(await rescanFile({ fileId: file.id }));
      if (scanStatus === "INFECTED") {
        toast.success(`Rescan queued for "${file.displayName}". It stays blocked until the result is in.`);
      } else {
        hide([file]);
        toast.success(`Rescan queued for "${file.displayName}"`);
      }
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to queue the rescan");
    } finally {
      setBusyId(null);
    }
  };

  const handleRescanFailed = () => {
    startBulk(async () => {
      try {
        const { files: fileCount, versions } = unwrap(await rescanFailed());
        hide(files.filter((f) => f.scanStatus === "FAILED"));
        toast.success(
          `Rescan queued for ${fileCount} ${fileCount === 1 ? "file" : "files"}` +
            (versions > 0 ? ` and ${versions} ${versions === 1 ? "version" : "versions"}` : ""),
        );
        router.refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to queue the rescans");
      }
    });
  };

  const handleRelease = () => {
    const target = releaseTarget;
    if (!target) return;
    startRelease(async () => {
      try {
        unwrap(await releaseFile({ fileId: target.id }));
        hide([target]);
        setReleaseTarget(null);
        toast.success(`Released "${target.displayName}"`);
        router.refresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to release the file");
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-center">
        <div className="relative flex w-full items-center sm:max-w-sm">
          {isSearching ? (
            <Loader2 className="absolute left-3 size-4 animate-spin text-muted-foreground" />
          ) : (
            <Search className="absolute left-3 size-4 text-muted-foreground" />
          )}
          <Input
            placeholder="Search by name, signature or email…"
            aria-label="Search quarantined files"
            value={term}
            maxLength={SEARCH_MAX_LENGTH}
            onChange={(e) => setTerm(e.target.value)}
            className="pl-9 border-0"
          />
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={handleRescanFailed}
          disabled={!scannerEnabled || failedCount === 0 || isBulkPending}
          title={scannerEnabled ? undefined : "Antivirus scanning is not configured"}
          className="h-10 cursor-pointer gap-1.5 sm:h-8"
        >
          {isBulkPending ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RefreshCw className="size-3.5" />
          )}
          Rescan failed
          {failedCount > 0 && (
            <Badge variant="secondary" className="ml-0.5 h-4 px-1 text-[11px]">
              {failedCount}
            </Badge>
          )}
        </Button>
      </div>

      <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
        <CardContent className="p-0">
          <ScrollArea className="max-h-[min(36rem,65dvh)]">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead>File name</TableHead>
                  <TableHead className="hidden w-56 md:table-cell">Verdict</TableHead>
                  <TableHead className="hidden w-44 @3xl/main:table-cell">Owner</TableHead>
                  <TableHead className="hidden w-44 @5xl/main:table-cell">Uploader</TableHead>
                  <TableHead className="hidden w-44 sm:table-cell">Scanned</TableHead>
                  <TableHead className="w-32 text-right sm:w-72">
                    <span className="sr-only sm:not-sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {files.map((file) => (
                  <TableRow key={file.id}>
                    <TableCell className="font-medium">
                      <div className="flex min-w-0 flex-col">
                        <span className="truncate" title={file.displayName}>
                          {file.displayName}
                        </span>
                        <span className="truncate font-mono text-xs font-normal text-muted-foreground">
                          {file.version !== null && `Version ${file.version} · `}
                          {file.mimeType} · {formatBytes(file.size)}
                          {file.inRecycleBin && " · in recycle bin"}
                        </span>
                        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-normal text-muted-foreground md:hidden">
                          <StatusBadge status={file.scanStatus} />
                          {file.scanSignature && (
                            <span className="truncate font-mono">{file.scanSignature}</span>
                          )}
                        </span>
                      </div>
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      <div className="flex min-w-0 flex-col items-start gap-1">
                        <StatusBadge status={file.scanStatus} />
                        {file.scanSignature && (
                          <span
                            className="max-w-full truncate font-mono text-xs text-muted-foreground"
                            title={file.scanSignature}
                          >
                            {file.scanSignature}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="hidden text-sm text-muted-foreground @3xl/main:table-cell">
                      <UserCell user={file.owner} fallback="Unowned" />
                    </TableCell>
                    <TableCell className="hidden text-sm text-muted-foreground @5xl/main:table-cell">
                      <UserCell user={file.uploader} fallback="Unknown" />
                    </TableCell>
                    <TableCell className="hidden text-xs text-muted-foreground sm:table-cell">
                      {file.scannedAt ? (
                        <div className="flex min-w-0 flex-col">
                          <span title={formatDate(file.scannedAt)}>
                            {formatRelativeDate(file.scannedAt)}
                          </span>
                          {file.scanEngine && (
                            <span className="truncate font-mono" title={file.scanEngine}>
                              {file.scanEngine}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span className="italic">Not completed</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {file.version !== null ? (
                        <Button variant="ghost" size="xs" asChild className="h-10 px-2.5 sm:h-8">
                          <Link href={`/files/${file.fileId}`}>Open file</Link>
                        </Button>
                      ) : (
                      <div className="flex items-center justify-end gap-1">
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => handleRescan(file)}
                          disabled={!scannerEnabled || busyId === file.id}
                          aria-label={`Rescan ${file.displayName}`}
                          className="h-10 min-w-10 cursor-pointer gap-1.5 px-2.5 sm:h-8"
                        >
                          {busyId === file.id ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <RotateCcw className="size-3.5" />
                          )}
                          <span className="hidden sm:inline">Rescan</span>
                        </Button>
                        {file.scanStatus === "INFECTED" && (
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={() => setReleaseTarget(file)}
                            aria-label={`Release ${file.displayName}`}
                            className="h-10 min-w-10 cursor-pointer gap-1.5 border-primary/20 px-2.5 text-primary hover:bg-primary/5 hover:text-primary sm:h-8"
                          >
                            <ShieldCheck className="size-3.5" />
                            <span className="hidden sm:inline">Release</span>
                          </Button>
                        )}
                        <PermanentDeleteButton
                          fileId={file.id}
                          displayName={file.displayName}
                          deleteAction={deleteQuarantinedFile}
                          onDeleted={() => {
                            hide([file]);
                            router.refresh();
                          }}
                        />
                      </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {files.length === 0 && (
              <TableEmpty>
                <div className="flex flex-col items-center justify-center space-y-1">
                  <ShieldCheck className="size-8 text-muted-foreground/30 stroke-[1.5]" />
                  <span className="text-sm font-medium">
                    {query ? "No matches" : "Quarantine is empty"}
                  </span>
                  <span className="text-xs text-muted-foreground/80">
                    {query
                      ? "No quarantined file matches the search."
                      : "No file is flagged or awaiting a failed scan."}
                  </span>
                </div>
              </TableEmpty>
            )}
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

      <AlertDialog
        open={releaseTarget !== null}
        onOpenChange={(open) => !open && !isReleasePending && setReleaseTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Release as a false positive?</AlertDialogTitle>
            <AlertDialogDescription>
              &quot;{releaseTarget?.displayName}&quot; was flagged as{" "}
              <span className="font-mono">{releaseTarget?.scanSignature ?? "malware"}</span>. Releasing
              it marks the file clean and makes it downloadable for everyone with access again. The
              signature stays on record in the audit log.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isReleasePending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                handleRelease();
              }}
              disabled={isReleasePending}
            >
              {isReleasePending ? <Loader2 className="size-4 animate-spin" /> : "Release file"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
