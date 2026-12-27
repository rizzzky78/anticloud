"use client";

import { useCallback, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { FolderIcon, Link2, LogOut, Search, Users, UsersRound } from "lucide-react";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { TableEmpty } from "@/components/table-empty";
import { useChanged } from "@/hooks/use-changed";
import { MimeIcon } from "@/components/file-list-types";
import { formatBytes, formatDate, formatRelativeDate } from "@/lib/format";
import { leaveShare } from "@/actions/roles";
import { unwrap } from "@/lib/result";
import type { SharedByMeEntry, SharedFolderEntry, SharedWithMeEntry } from "@/lib/api/types";
import { LoadMore } from "@/components/load-more";
import { ScrollArea } from "@/components/ui/scroll-area";
import { AppFileViewer, usePreviewParam, viewerLinkClick } from "@/components/file-viewer";

/** Rows rendered per step; the rest mount as the user scrolls. */
const RENDER_STEP = 50;

/**
 * Incremental rendering for a list already in memory (the share lists are
 * bounded server-side), so long lists don't mount hundreds of rows at once.
 */
function useRenderWindow(total: number) {
  const [limit, setLimit] = useState(RENDER_STEP);
  const showMore = useCallback(() => setLimit((l) => l + RENDER_STEP), []);
  return { limit, hasMore: total > limit, showMore };
}

const ROLE_LABEL: Record<string, string> = {
  VIEWER: "Viewer",
  EDITOR: "Editor",
  ADMIN: "Manager",
  SUPERADMIN: "Manager",
  GUEST: "Viewer",
};

interface SharedClientProps {
  withMe: SharedWithMeEntry[];
  byMe: SharedByMeEntry[];
  folders: SharedFolderEntry[];
}

function FileCell({
  id,
  name,
  mimeType,
  meta,
  onOpen,
}: {
  id: string;
  name: string;
  mimeType: string;
  /** Open in the page's viewer instead of navigating to the detail page. */
  onOpen?: () => void;
  /** Secondary line shown only on phones, where the detail columns are hidden. */
  meta?: string;
}) {
  return (
    <Link
      href={`/files/${id}`}
      onClick={viewerLinkClick(onOpen)}
      className="group/file flex min-w-0 items-center gap-3 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <div className="shrink-0 rounded border border-border/40 bg-muted/60 p-2">
        <MimeIcon mimeType={mimeType} className="size-4 text-muted-foreground" />
      </div>
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium group-hover/file:underline" title={name}>
          {name}
        </span>
        {meta && (
          <span className="truncate text-xs text-muted-foreground sm:hidden">
            {meta}
          </span>
        )}
      </span>
    </Link>
  );
}

function plural(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

export function SharedClient({ withMe, byMe, folders }: SharedClientProps) {
  const [query, setQuery] = useState("");
  const [incoming, setIncoming] = useState(withMe);
  const [isPending, startTransition] = useTransition();
  const router = useRouter();
  if (useChanged(withMe)) setIncoming(withMe);

  const q = query.trim().toLowerCase();
  const filteredIncoming = incoming.filter((f) => f.displayName.toLowerCase().includes(q));
  const filteredOutgoing = byMe.filter((f) => f.displayName.toLowerCase().includes(q));
  const incomingWindow = useRenderWindow(filteredIncoming.length);
  const outgoingWindow = useRenderWindow(filteredOutgoing.length);

  // The viewer walks the list the open file belongs to (incoming or outgoing).
  const viewer = usePreviewParam();
  const viewerFiles = (
    filteredIncoming.some((f) => f.fileId === viewer.openId) ? filteredIncoming : filteredOutgoing
  ).map((f) => ({ id: f.fileId, displayName: f.displayName, mimeType: f.mimeType, size: f.size }));

  const handleLeave = (entry: SharedWithMeEntry) => {
    startTransition(async () => {
      try {
        unwrap(await leaveShare({ fileId: entry.fileId }));
        setIncoming((prev) => prev.filter((f) => f.fileId !== entry.fileId));
        /** A group may still share the file: the fresh list then shows it again, "via" that group. */
        router.refresh();
        toast.success(`Removed "${entry.displayName}" from your shared files`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to remove share");
      }
    });
  };

  return (
    <>
    <Tabs defaultValue="with-me" className="space-y-4">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <TabsList className="w-full sm:w-auto">
          <TabsTrigger value="with-me">
            With me <span className="tabular-nums opacity-75">{incoming.length}</span>
          </TabsTrigger>
          <TabsTrigger value="by-me">
            By me <span className="tabular-nums opacity-75">{byMe.length}</span>
          </TabsTrigger>
        </TabsList>
        <div className="relative w-full sm:max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by name…"
            aria-label="Filter shared files by name"
            className="pl-9"
          />
        </div>
      </div>

      <TabsContent value="with-me" className="space-y-4">
        {folders.filter((f) => f.name.toLowerCase().includes(q)).length > 0 && (
          <ScrollArea className="-mx-1 max-h-56">
          <div className="grid grid-cols-1 gap-2 p-1 sm:grid-cols-2 sm:gap-3 @3xl/main:grid-cols-3">
            {folders
              .filter((f) => f.name.toLowerCase().includes(q))
              .map((f) => (
                <Link
                  key={f.path}
                  href={`/files?folderPath=${encodeURIComponent(f.path)}`}
                  className="flex min-w-0 items-center gap-3 rounded-xl border bg-card p-3 shadow-xs outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <div className="shrink-0 rounded bg-muted p-2">
                    <FolderIcon className="size-4 text-muted-foreground" />
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{f.name}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {ROLE_LABEL[f.role] ?? f.role}
                      {f.viaGroup ? ` · via ${f.viaGroup}` : ""}
                      {f.owner ? ` · ${f.owner}` : ""}
                      {f.expiresAt ? ` · until ${formatDate(f.expiresAt)}` : ""}
                    </p>
                  </div>
                </Link>
              ))}
          </div>
          </ScrollArea>
        )}
        <Card className="py-0">
          <CardContent className="p-0">
            <ScrollArea className="max-h-[min(36rem,65dvh)]">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead>File</TableHead>
                  <TableHead className="hidden w-44 sm:table-cell">Access</TableHead>
                  <TableHead className="hidden w-40 md:table-cell">Shared by</TableHead>
                  <TableHead className="hidden w-24 @3xl/main:table-cell">Size</TableHead>
                  <TableHead className="hidden w-40 sm:table-cell">Shared</TableHead>
                  <TableHead className="w-12 text-right sm:w-14">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredIncoming.slice(0, incomingWindow.limit).map((f) => (
                    <TableRow key={f.fileId}>
                      <TableCell>
                        <FileCell
                          onOpen={() => viewer.open(f.fileId)}
                          id={f.fileId}
                          name={f.displayName}
                          mimeType={f.mimeType}
                          meta={[
                            ROLE_LABEL[f.role] ?? f.role,
                            f.viaGroup && `via ${f.viaGroup}`,
                            f.sharedBy ?? f.owner,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        />
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        <div className="flex flex-wrap gap-1">
                          <Badge variant="secondary" className="text-xs">
                            {ROLE_LABEL[f.role] ?? f.role}
                          </Badge>
                          {f.viaGroup && (
                            <Badge variant="outline" className="gap-1 text-xs">
                              <Users className="size-3" /> {f.viaGroup}
                            </Badge>
                          )}
                          {f.expiresAt && (
                            <Badge variant="outline" className="text-xs">
                              until {formatDate(f.expiresAt)}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="hidden md:table-cell text-sm text-muted-foreground">
                        {f.sharedBy ?? f.owner ?? "—"}
                      </TableCell>
                      <TableCell className="hidden @3xl/main:table-cell text-sm">
                        {formatBytes(f.size)}
                      </TableCell>
                      <TableCell className="hidden sm:table-cell text-sm text-muted-foreground">
                        {formatRelativeDate(f.sharedAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        {!f.viaGroup && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-10 text-muted-foreground hover:text-destructive md:size-8"
                          title="Remove from my shared files"
                          aria-label={`Remove ${f.displayName} from my shared files`}
                          disabled={isPending}
                          onClick={() => handleLeave(f)}
                        >
                          <LogOut className="size-4" />
                        </Button>
                        )}
                      </TableCell>
                    </TableRow>
                ))}
              </TableBody>
            </Table>
            {filteredIncoming.length === 0 && (
              <TableEmpty>
                {q
                  ? "No shared files match this name."
                  : folders.length > 0
                    ? "No single files have been shared with you. Open a shared folder above."
                    : "Nothing has been shared with you yet."}
              </TableEmpty>
            )}
            {incomingWindow.hasMore && (
              <LoadMore
                hasMore
                status="idle"
                onLoadMore={incomingWindow.showMore}
                loadedCount={incomingWindow.limit}
              />
            )}
            </ScrollArea>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="by-me" className="space-y-4">
        <Card className="py-0">
          <CardContent className="p-0">
            <ScrollArea className="max-h-[min(36rem,65dvh)]">
            <Table className="table-fixed">
              <TableHeader>
                <TableRow>
                  <TableHead>File</TableHead>
                  <TableHead className="hidden w-64 sm:table-cell">Shared with</TableHead>
                  <TableHead className="hidden w-24 @3xl/main:table-cell">Size</TableHead>
                  <TableHead className="hidden w-40 md:table-cell">Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredOutgoing.slice(0, outgoingWindow.limit).map((f) => (
                    <TableRow key={f.fileId}>
                      <TableCell>
                        <FileCell
                          onOpen={() => viewer.open(f.fileId)}
                          id={f.fileId}
                          name={f.displayName}
                          mimeType={f.mimeType}
                          meta={[
                            f.people > 0 && plural(f.people, "person", "people"),
                            f.groups > 0 && plural(f.groups, "group", "groups"),
                            f.activeLinks > 0 && plural(f.activeLinks, "link", "links"),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        />
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">
                        <div className="flex flex-wrap gap-1">
                          {f.people > 0 && (
                            <Badge variant="secondary" className="gap-1 text-xs">
                              <Users className="size-3" /> {plural(f.people, "person", "people")}
                            </Badge>
                          )}
                          {f.groups > 0 && (
                            <Badge variant="secondary" className="gap-1 text-xs">
                              <UsersRound className="size-3" /> {plural(f.groups, "group", "groups")}
                            </Badge>
                          )}
                          {f.activeLinks > 0 && (
                            <Badge variant="outline" className="gap-1 text-xs">
                              <Link2 className="size-3" /> {plural(f.activeLinks, "link", "links")}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="hidden @3xl/main:table-cell text-sm">
                        {formatBytes(f.size)}
                      </TableCell>
                      <TableCell className="hidden text-sm text-muted-foreground md:table-cell">
                        {formatRelativeDate(f.updatedAt)}
                      </TableCell>
                    </TableRow>
                ))}
              </TableBody>
            </Table>
            {filteredOutgoing.length === 0 && (
              <TableEmpty>
                {q ? "No shared files match this name." : "You are not sharing any files."}
              </TableEmpty>
            )}
            {outgoingWindow.hasMore && (
              <LoadMore
                hasMore
                status="idle"
                onLoadMore={outgoingWindow.showMore}
                loadedCount={outgoingWindow.limit}
              />
            )}
            </ScrollArea>
          </CardContent>
        </Card>
      </TabsContent>
    </Tabs>
    <AppFileViewer files={viewerFiles} viewer={viewer} />
    </>
  );
}
