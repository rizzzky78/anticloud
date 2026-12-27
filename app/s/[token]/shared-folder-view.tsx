import Link from "next/link";
import { ArrowLeft, ChevronRight, Clock, Download, Eye, FolderIcon, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/empty-state";
import { LocalDate } from "@/components/relative-date";
import type { components } from "@/lib/api/schema";
import { SharedFileView } from "./shared-file-view";
import { SharedFolderFiles } from "./shared-folder-files";

interface SharedFolderViewProps {
  token: string;
  /** Landing data of a FOLDER link: the `?file=` it opened, or the `?dir=` listing. */
  content: components["schemas"]["ShareContentView"];
}

function hrefFor(token: string, params: Record<string, string>) {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
  return `/s/${token}${qs ? `?${qs}` : ""}`;
}

function MissingCard({ token }: { token: string }) {
  return (
    <Card className="w-full max-w-md">
      <CardHeader>
        <CardTitle className="text-base">Not available</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm text-muted-foreground">
        <p>This item is not part of the shared folder or is no longer available.</p>
        <Button asChild variant="outline" size="sm">
          <Link href={`/s/${token}`}>Back to the shared folder</Link>
        </Button>
      </CardContent>
    </Card>
  );
}

/**
 * Browsable, anonymous view of a FOLDER share link. Rust resolves `?dir=` / `?file=` inside
 * the shared folder, lists the directory and logs the opened file.
 */
export function SharedFolderView({ token, content }: SharedFolderViewProps) {
  const rootName = content.folderName ?? "";
  const downloadsLeft = content.downloadsLeft ?? null;
  const sharedBy = content.sharedBy ?? null;
  const expiresAt = content.expiresAt ?? null;

  if (content.missing) return <MissingCard token={token} />;

  const file = content.file;
  if (file) {
    const backDir = file.dir ?? "";
    return (
      <div className="flex w-full max-w-3xl flex-col gap-3">
        <Link
          href={hrefFor(token, { dir: backDir })}
          className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" /> {backDir ? backDir.split("/").pop() : rootName}
        </Link>
        <SharedFileView
          file={file}
          contentUrl={`/api/s/${token}?file=${encodeURIComponent(file.id)}`}
          allowDownload={content.allowDownload}
          sharedBy={sharedBy}
          expiresAt={expiresAt}
          downloadsLeft={downloadsLeft}
        />
      </div>
    );
  }

  const listing = content.listing;
  if (!listing) return <MissingCard token={token} />;
  const rel = content.dir ?? "";
  const crumbs = rel ? rel.split("/") : [];
  const canDownload = content.allowDownload && downloadsLeft !== 0;

  return (
    <Card className="w-full max-w-4xl">
      <CardHeader className="space-y-3">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <div className="rounded-lg border bg-muted/60 p-3">
              <FolderIcon className="size-6 text-muted-foreground" />
            </div>
            <div className="min-w-0 space-y-1">
              <CardTitle className="break-words text-base leading-snug">{rootName}</CardTitle>
              {crumbs.length > 0 && (
              <nav aria-label="Folder path" className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                <Link href={hrefFor(token, {})} className="hover:text-foreground hover:underline">
                  {rootName}
                </Link>
                {crumbs.map((seg, i) => (
                  <span key={i} className="flex items-center gap-1">
                    <ChevronRight className="size-3" />
                    <Link
                      href={hrefFor(token, { dir: crumbs.slice(0, i + 1).join("/") })}
                      className="break-all hover:text-foreground hover:underline"
                    >
                      {seg}
                    </Link>
                  </span>
                ))}
              </nav>
              )}
            </div>
          </div>
          {canDownload && (listing.files.length > 0 || listing.folders.length > 0) && (
            <Button asChild size="sm" className="shrink-0">
              <a href={`/api/s/${token}/zip${rel ? `?dir=${encodeURIComponent(rel)}` : ""}`} rel="nofollow">
                <Download className="mr-2 size-4" /> Download {rel ? "this folder" : "all"} (ZIP)
              </a>
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          {sharedBy && (
            <Badge variant="outline" className="gap-1 font-normal">
              <User className="size-3" /> Shared by {sharedBy}
            </Badge>
          )}
          {expiresAt && (
            <Badge variant="outline" className="gap-1 font-normal">
              <Clock className="size-3" /> Expires <LocalDate iso={expiresAt} />
            </Badge>
          )}
          {!content.allowDownload && (
            <Badge variant="outline" className="gap-1 font-normal">
              <Eye className="size-3" /> View only
            </Badge>
          )}
          {content.allowDownload && downloadsLeft !== null && (
            <Badge variant="outline" className="font-normal">
              {downloadsLeft} download{downloadsLeft === 1 ? "" : "s"} left
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent>
        {listing.folders.length === 0 && listing.files.length === 0 ? (
          <EmptyState title="This folder is empty" description="Nothing has been shared here yet." />
        ) : (
          <ScrollArea className="max-h-[min(36rem,65dvh)] rounded-lg border">
          <ul className="divide-y">
            {listing.folders.map((f) => (
              <li key={f.dir}>
                <Link
                  href={hrefFor(token, { dir: f.dir })}
                  className="flex min-h-11 items-center gap-3 px-3 py-2 text-sm hover:bg-muted/50"
                >
                  <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium">{f.name}</span>
                </Link>
              </li>
            ))}
            <SharedFolderFiles
              token={token}
              canDownload={canDownload}
              usedUp={content.allowDownload && downloadsLeft === 0}
              files={listing.files.map((file) => ({
                id: file.id,
                displayName: file.displayName,
                mimeType: file.mimeType,
                size: file.size,
                updatedAt: file.updatedAt,
                kind: file.previewKind ?? null,
                blocked: file.blocked,
              }))}
            />
          </ul>
          </ScrollArea>
        )}
        {listing.truncated && (
          <p className="mt-3 text-xs text-muted-foreground">
            Showing the first {listing.files.length} files.{" "}
            {canDownload
              ? "Download the folder to get everything."
              : "Ask the person who shared it for the others."}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
