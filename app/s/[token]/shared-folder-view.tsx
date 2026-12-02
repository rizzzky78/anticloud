import Link from "next/link";
import { ArrowLeft, ChevronRight, Clock, Download, Eye, FolderIcon, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { EmptyState } from "@/components/empty-state";
import { getFileIcon } from "@/components/file-list-types";
import { formatBytes, formatDate } from "@/lib/format";
import { recordShareAccess, type ResolvedShareLink } from "@/lib/share-links";
import {
  findFolderLinkFile,
  listFolderLinkDir,
  relativeDir,
  resolveLinkDir,
} from "@/lib/share-folders";
import { SharedFileView } from "./shared-file-view";

interface SharedFolderViewProps {
  token: string;
  link: ResolvedShareLink;
  dir: string | undefined;
  fileId: string | undefined;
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

/** Browsable, anonymous view of a FOLDER share link. */
export async function SharedFolderView({ token, link, dir, fileId }: SharedFolderViewProps) {
  const root = link.folder!.path;
  const rootName = link.folder!.name;
  const downloadsLeft =
    link.maxDownloads !== null ? Math.max(0, link.maxDownloads - link.downloadCount) : null;

  if (fileId) {
    const file = await findFolderLinkFile(root, fileId);
    if (!file) return <MissingCard token={token} />;
    await recordShareAccess(link, "VIEW", { detail: file.displayName });
    const backDir = relativeDir(root, file.folderPath);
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
          allowDownload={link.allowDownload && downloadsLeft !== 0}
          sharedBy={link.createdBy?.name ?? null}
          expiresAt={link.expiresAt}
          downloadsLeft={downloadsLeft}
        />
      </div>
    );
  }

  const abs = resolveLinkDir(root, dir);
  if (!abs) return <MissingCard token={token} />;
  const listing = await listFolderLinkDir(root, abs);
  const rel = relativeDir(root, abs);
  const crumbs = rel ? rel.split("/") : [];
  const canDownload = link.allowDownload && downloadsLeft !== 0;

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
          {link.createdBy && (
            <Badge variant="outline" className="gap-1 font-normal">
              <User className="size-3" /> Shared by {link.createdBy.name}
            </Badge>
          )}
          {link.expiresAt && (
            <Badge variant="outline" className="gap-1 font-normal">
              <Clock className="size-3" /> Expires {formatDate(link.expiresAt.toISOString())}
            </Badge>
          )}
          {!link.allowDownload && (
            <Badge variant="outline" className="gap-1 font-normal">
              <Eye className="size-3" /> View only
            </Badge>
          )}
          {link.allowDownload && downloadsLeft !== null && (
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
          <ul className="divide-y rounded-lg border">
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
            {listing.files.map((file) => {
              const Icon = getFileIcon(file.mimeType);
              return (
                <li key={file.id} className="flex min-h-11 items-center gap-3 px-3 py-2 text-sm">
                  <Link
                    href={hrefFor(token, { file: file.id })}
                    className="flex min-w-0 flex-1 items-center gap-3 hover:underline"
                  >
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{file.displayName}</span>
                  </Link>
                  <span className="hidden whitespace-nowrap text-xs text-muted-foreground sm:inline">
                    {formatBytes(file.size)}
                  </span>
                  <span className="hidden whitespace-nowrap text-xs text-muted-foreground md:inline">
                    {formatDate(file.updatedAt)}
                  </span>
                  {canDownload && (
                    <Button asChild variant="ghost" size="icon" className="size-9 shrink-0">
                      <a
                        href={`/api/s/${token}?file=${encodeURIComponent(file.id)}`}
                        rel="nofollow"
                        aria-label={`Download ${file.displayName}`}
                      >
                        <Download className="size-4" />
                      </a>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {listing.truncated && (
          <p className="mt-3 text-xs text-muted-foreground">
            Showing the first {listing.files.length} files. Download the folder to get everything.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
