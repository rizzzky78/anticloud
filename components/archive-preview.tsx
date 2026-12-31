"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Download, FileArchive, FileIcon, FolderIcon, FolderOpen, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { PreviewStatus } from "@/components/office-preview";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useChanged } from "@/hooks/use-changed";
import { ArchiveError, countBytes, listFolder, openArchive, type ArchiveEntry } from "@/lib/archive";
import { formatBytes, formatDate } from "@/lib/format";
import { saveBlob, saveItemsAsZip } from "@/lib/image-tools/save";
import { splitExtension } from "@/lib/paths";
import { ARCHIVE_MAX_BYTES } from "@/lib/preview-kind";
import { cn } from "@/lib/utils";

interface ArchivePreviewProps {
  /** Same-origin URL of the archive's bytes. */
  src: string;
  name: string;
  size: number | string;
  /** Fill the parent's height instead of using the default capped height. */
  fill?: boolean;
  /** `src` is a share link's download, which its owner may have limited: say so before loading it. */
  countsAsDownload?: boolean;
}

type State =
  | { status: "ask" }
  /** `loaded` is null once every byte is here and the contents are being listed. */
  | { status: "loading"; loaded: number | null }
  /** `canRetry`: loading it again may help, unlike for a file that is not a readable archive. */
  | { status: "error"; message: string; canRetry: boolean }
  | { status: "ready"; entries: ArchiveEntry[] };

/** Rows a folder shows at once; the rest follow on request. */
const ROWS_STEP = 500;

const totalSize = (entries: Iterable<ArchiveEntry>) => {
  let total = 0;
  for (const entry of entries) total += entry.size;
  return total;
};

/**
 * Opens an archive inside the browser. Nothing is fetched until the visitor agrees; the bytes
 * then stay in this tab, where they are listed and unpacked, and go away with the view.
 */
export function ArchivePreview({ src, name, size, fill, countsAsDownload = false }: ArchivePreviewProps) {
  const [state, setState] = useState<State>({ status: "ask" });
  const abortRef = useRef<AbortController | null>(null);
  if (useChanged(src)) setState({ status: "ask" });
  /** Leaving the view, or showing another file in it, stops the download. */
  useEffect(() => () => abortRef.current?.abort(), [src]);

  const open = async () => {
    const controller = new AbortController();
    abortRef.current = controller;
    setState({ status: "loading", loaded: 0 });
    let isLoaded = false;
    try {
      const res = await fetch(src, { signal: controller.signal, credentials: "same-origin" });
      if (res.status === 410) throw new ArchiveError("This link has ended, or its downloads are used up.");
      if (!res.ok || !res.body) throw new ArchiveError("The archive could not be loaded.");
      let shown = 0;
      const counted = res.body.pipeThrough(
        countBytes((loaded) => {
          /** At most one render per 1% of the archive. */
          if (loaded - shown < Number(size) / 100 || controller.signal.aborted) return;
          shown = loaded;
          setState({ status: "loading", loaded });
        }),
      );
      const archive = await new Response(counted).blob();
      if (controller.signal.aborted) return;
      isLoaded = true;
      setState({ status: "loading", loaded: null });
      const entries = await openArchive(archive, name);
      if (!controller.signal.aborted) setState({ status: "ready", entries });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!(error instanceof ArchiveError)) console.error("[archive-preview] open failed:", error);
      setState({
        status: "error",
        message: error instanceof ArchiveError ? error.message : "The archive could not be opened.",
        canRetry: !isLoaded,
      });
    }
  };

  const cancel = () => {
    abortRef.current?.abort();
    setState({ status: "ask" });
  };

  if (state.status === "ready") {
    return <ArchiveBrowser entries={state.entries} name={name} fill={fill} />;
  }
  if (state.status === "error") {
    return (
      <div className="flex w-full flex-col items-center gap-3">
        <PreviewStatus state="error">{state.message}</PreviewStatus>
        {/* Back to the question: on a share link, another try is another download. */}
        {state.canRetry && (
          <Button variant="outline" size="sm" onClick={() => setState({ status: "ask" })}>
            Try again
          </Button>
        )}
      </div>
    );
  }

  const percent =
    state.status === "loading" ? (state.loaded === null ? 100 : (state.loaded / Math.max(1, Number(size))) * 100) : 0;
  return (
    <div
      className={cn(
        "flex w-full flex-col items-center justify-center gap-4 rounded-lg border bg-muted/30 p-6 text-center",
        fill ? "h-full" : "min-h-60",
      )}
    >
      <FileArchive className="size-16 text-muted-foreground" />
      {state.status === "ask" ? (
        <>
          <div className="space-y-1">
            <p className="text-sm font-medium">Open this archive in your browser?</p>
            <p className="max-w-sm text-xs text-pretty text-muted-foreground">
              {formatBytes(String(size))} will be loaded into this tab, so you can look inside and download only the
              files you need. It is unpacked on your device, not on the server.
              {countsAsDownload && " Each time you open it counts as one download of this link."}
            </p>
          </div>
          <Button size="sm" onClick={open}>
            <FolderOpen /> Open archive
          </Button>
        </>
      ) : (
        <>
          <div className="w-full max-w-xs space-y-2">
            <Progress value={Math.min(100, percent)} aria-label="Loading archive" />
            <p className="text-xs text-muted-foreground tabular-nums">
              {state.loaded === null
                ? "Reading contents…"
                : `${formatBytes(String(state.loaded))} of ${formatBytes(String(size))}`}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={cancel}>
            Cancel
          </Button>
        </>
      )}
    </div>
  );
}

function ArchiveBrowser({ entries, name, fill }: { entries: ArchiveEntry[]; name: string; fill?: boolean }) {
  const [folder, setFolder] = useState("");
  const [rows, setRows] = useState(ROWS_STEP);
  const [selected, setSelected] = useState<ReadonlySet<ArchiveEntry>>(new Set());
  const [password, setPassword] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const { folders, files } = useMemo(() => listFolder(entries, folder), [entries, folder]);
  const hasEncrypted = useMemo(() => entries.some((entry) => entry.encrypted), [entries]);

  const goTo = (path: string) => {
    setFolder(path);
    setRows(ROWS_STEP);
  };

  const select = (changed: ArchiveEntry[], checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const entry of changed) {
        if (checked) next.add(entry);
        else next.delete(entry);
      }
      return next;
    });
  };

  /** Checked, unchecked, or partly checked for a folder. */
  const checkedState = (group: ArchiveEntry[]) => {
    const count = group.reduce((n, entry) => n + (selected.has(entry) ? 1 : 0), 0);
    return count === 0 ? false : count === group.length ? true : ("indeterminate" as const);
  };

  const save = async (chosen: ArchiveEntry[]) => {
    if (chosen.length === 0) return;
    if (totalSize(chosen) > ARCHIVE_MAX_BYTES) {
      toast.error(`Select at most ${formatBytes(String(ARCHIVE_MAX_BYTES))} to unpack at once`);
      return;
    }
    if (!password && chosen.some((entry) => entry.encrypted)) {
      toast.error("Enter the archive's password first.");
      return;
    }
    setIsSaving(true);
    try {
      if (chosen.length === 1) {
        saveBlob(await chosen[0].read(password), chosen[0].path.split("/").pop() ?? "file");
      } else {
        await saveItemsAsZip(
          chosen.map((entry) => {
            const slash = entry.path.lastIndexOf("/");
            return {
              relativeDir: slash < 0 ? "" : entry.path.slice(0, slash),
              name: entry.path.slice(slash + 1),
              lastModified: entry.modified ?? undefined,
              read: () => entry.read(password),
            };
          }),
          `${splitExtension(name).base}-selected.zip`,
        );
      }
    } catch (error) {
      if (!(error instanceof ArchiveError)) console.error("[archive-preview] unpack failed:", error);
      toast.error(error instanceof ArchiveError ? error.message : "The files could not be unpacked");
    } finally {
      setIsSaving(false);
    }
  };

  const here = [...folders.flatMap((f) => f.entries), ...files.map((f) => f.entry)];
  const segments = folder ? folder.split("/") : [];
  const shownFolders = folders.slice(0, rows);
  const shownFiles = files.slice(0, rows - shownFolders.length);
  const hidden = folders.length + files.length - shownFolders.length - shownFiles.length;

  if (entries.length === 0) {
    return (
      <p className="w-full rounded-lg border bg-muted/30 p-8 text-center text-sm text-muted-foreground">
        This archive has no files.
      </p>
    );
  }

  return (
    <div className={cn("flex w-full min-w-0 flex-col gap-3 text-left", fill && "h-full min-h-0 sm:px-14")}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Breadcrumb className="min-w-0">
          <BreadcrumbList className="text-xs sm:text-sm">
            {[name, ...segments].map((label, i) => (
              <Fragment key={i}>
                {i > 0 && <BreadcrumbSeparator />}
                <BreadcrumbItem className="min-w-0">
                  {i === segments.length ? (
                    <BreadcrumbPage className="max-w-[12rem] truncate sm:max-w-[20rem]">{label}</BreadcrumbPage>
                  ) : (
                    <button
                      type="button"
                      onClick={() => goTo(segments.slice(0, i).join("/"))}
                      className="max-w-[10rem] cursor-pointer truncate rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 sm:max-w-[16rem]"
                    >
                      {label}
                    </button>
                  )}
                </BreadcrumbItem>
              </Fragment>
            ))}
          </BreadcrumbList>
        </Breadcrumb>
        {hasEncrypted && (
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="off"
            placeholder="Archive password"
            aria-label="Archive password"
            className="h-9 w-full sm:w-52"
          />
        )}
      </div>

      <ScrollArea className={cn("rounded-xl border bg-card shadow-xs", fill ? "min-h-0 flex-1" : "max-h-[60dvh]")}>
        <Table className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-11 py-0 pr-0 pl-1 sm:w-12 sm:pl-2">
                <div className="flex size-10 items-center justify-center">
                  <Checkbox
                    checked={checkedState(here)}
                    onCheckedChange={(checked) => select(here, checked === true)}
                    aria-label="Select everything in this folder"
                  />
                </div>
              </TableHead>
              <TableHead className="py-3 pr-2 pl-2 sm:pl-3">Name</TableHead>
              <TableHead className="w-24 py-3">Size</TableHead>
              <TableHead className="hidden w-32 py-3 md:table-cell">Modified</TableHead>
              <TableHead className="w-12 sm:w-14">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shownFolders.map((sub) => (
              <ArchiveRow
                key={`folder:${sub.name}`}
                name={sub.name}
                size={totalSize(sub.entries)}
                checked={checkedState(sub.entries)}
                onCheckedChange={(checked) => select(sub.entries, checked)}
                onOpen={() => goTo(folder ? `${folder}/${sub.name}` : sub.name)}
                onDownload={() => save(sub.entries)}
                disabled={isSaving}
              />
            ))}
            {shownFiles.map(({ name: fileName, entry }, i) => (
              <ArchiveRow
                /** An archive may hold the same path twice. */
                key={`file:${i}:${fileName}`}
                name={fileName}
                size={entry.size}
                modified={entry.modified}
                checked={selected.has(entry)}
                onCheckedChange={(checked) => select([entry], checked)}
                onDownload={() => save([entry])}
                disabled={isSaving}
              />
            ))}
          </TableBody>
        </Table>
        {hidden > 0 && (
          <div className="flex justify-center border-t p-2">
            <Button variant="ghost" size="sm" onClick={() => setRows(rows + ROWS_STEP)}>
              Show more ({hidden.toLocaleString()} left)
            </Button>
          </div>
        )}
      </ScrollArea>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground tabular-nums" aria-live="polite">
          {selected.size > 0
            ? `${selected.size.toLocaleString()} selected · ${formatBytes(String(totalSize(selected)))}`
            : `${entries.length.toLocaleString()} ${entries.length === 1 ? "file" : "files"} · ${formatBytes(String(totalSize(entries)))}`}
        </p>
        <div className="flex items-center gap-2">
          {selected.size > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setSelected(new Set())} disabled={isSaving}>
              Clear
            </Button>
          )}
          <Button size="sm" onClick={() => save([...selected])} disabled={isSaving || selected.size === 0}>
            {isSaving ? <Loader2 className="animate-spin" /> : <Download />}
            {isSaving ? "Unpacking…" : "Download selected"}
          </Button>
        </div>
      </div>
    </div>
  );
}

function ArchiveRow({
  name,
  size,
  modified,
  checked,
  onCheckedChange,
  onOpen,
  onDownload,
  disabled,
}: {
  name: string;
  size: number;
  modified?: Date | null;
  checked: boolean | "indeterminate";
  onCheckedChange: (checked: boolean) => void;
  /** Folders only. */
  onOpen?: () => void;
  onDownload: () => void;
  disabled: boolean;
}) {
  const Icon = onOpen ? FolderIcon : FileIcon;
  const label = (
    <>
      <Icon className="size-4 shrink-0 text-muted-foreground" />
      <span className="truncate" title={name}>
        {name}
      </span>
    </>
  );
  return (
    <TableRow data-state={checked === true ? "selected" : undefined}>
      <TableCell className="w-11 py-0 pr-0 pl-1 sm:w-12 sm:pl-2">
        <div className="flex size-10 items-center justify-center">
          <Checkbox
            checked={checked}
            onCheckedChange={(next) => onCheckedChange(next === true)}
            aria-label={`Select ${name}`}
          />
        </div>
      </TableCell>
      <TableCell className="py-2 pr-2 pl-2 font-medium sm:pl-3">
        {onOpen ? (
          <button
            type="button"
            onClick={onOpen}
            className="flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-sm text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {label}
          </button>
        ) : (
          <span className="flex min-w-0 items-center gap-3">{label}</span>
        )}
      </TableCell>
      <TableCell className="py-2 text-muted-foreground tabular-nums">{formatBytes(String(size))}</TableCell>
      <TableCell className="hidden py-2 text-muted-foreground md:table-cell">
        {modified ? formatDate(modified.toISOString()) : "—"}
      </TableCell>
      <TableCell className="w-12 py-0 pr-1 pl-0 text-right sm:w-14 sm:pr-2">
        <Button
          variant="ghost"
          size="icon"
          className="size-10 rounded-full md:size-8"
          onClick={onDownload}
          disabled={disabled}
          aria-label={`Download ${name}`}
        >
          <Download className="size-4" />
        </Button>
      </TableCell>
    </TableRow>
  );
}
