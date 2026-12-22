"use client";

import { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronsUpDown,
  CircleCheck,
  Folder,
  FolderPlus,
  HardDrive,
  Loader2,
  Lock,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { checkUploadTarget, listFolderTargets, type UploadTargetCheck } from "@/actions/folders";
import { unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { cn } from "@/lib/utils";

/** An existing folder, optionally with a new subfolder to create inside it. */
export interface FolderChoice {
  parent: string;
  newName: string | null;
}

export function choicePath(c: FolderChoice): string {
  if (!c.newName) return c.parent;
  return c.parent === "/" ? `/${c.newName}` : `${c.parent}/${c.newName}`;
}

function nameOf(path: string) {
  return path === "/" ? "My Files" : path.split("/").filter(Boolean).pop()!;
}

function parentOf(path: string) {
  const parts = path.split("/").filter(Boolean);
  parts.pop();
  return parts.length ? "/" + parts.join("/") : "/";
}

/** Same rules the server applies (lib/paths sanitizeDisplayName + folder name schema). */
function localNameError(name: string, siblings: Set<string>): string | null {
  const v = name.trim();
  if (!v) return "Enter a folder name";
  if (/[\\/]/.test(v)) return "Folder names can't contain / or \\";
  if (v === "." || v === "..") return "That name isn't allowed";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return "Folder names can't contain control characters";
  if (v.length > 128) return "Use 128 characters or fewer";
  if (siblings.has(v.toLowerCase())) return "A folder with this name already exists here — pick it from the list";
  return null;
}

type Status =
  | { state: "checking" }
  | { state: "done"; result: UploadTargetCheck }
  | { state: "error" };

/**
 * Destination picker for uploads: browse/search every folder you can see, or
 * name a new subfolder to be created when the upload starts. The choice is
 * validated against your permissions live, before anything is submitted.
 */
export function FolderPicker({
  value,
  onChange,
  onValidityChange,
  disabled,
  id,
}: {
  value: FolderChoice;
  onChange: (v: FolderChoice) => void;
  /** Called with true only when the server confirmed the destination. */
  onValidityChange?: (ok: boolean) => void;
  disabled?: boolean;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<"browse" | "create">("browse");
  const [folders, setFolders] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraft] = useState("");
  const [status, setStatus] = useState<Status>({ state: "checking" });

  // Folder list: loaded once per mount, refreshed when the popover opens.
  useEffect(() => {
    if (!open && folders) return;
    let cancelled = false;
    listFolderTargets()
      .then(unwrap)
      .then((paths) => {
        if (!cancelled) {
          setFolders(paths);
          setLoadError(false);
        }
      })
      .catch(() => !cancelled && setLoadError(true));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Live permission check of the current choice.
  const path = choicePath(value);
  if (useChanged(value.parent, value.newName)) setStatus({ state: "checking" });
  useEffect(() => {
    let cancelled = false;
    onValidityChange?.(false);
    const t = setTimeout(() => {
      checkUploadTarget({ path: value.parent, ...(value.newName ? { newName: value.newName } : {}) })
        .then(unwrap)
        .then((result) => {
          if (cancelled) return;
          setStatus({ state: "done", result });
          onValidityChange?.(result.ok);
        })
        .catch(() => !cancelled && setStatus({ state: "error" }));
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.parent, value.newName]);

  const siblings = useMemo(() => {
    const set = new Set<string>();
    for (const p of folders ?? []) {
      if (p !== "/" && parentOf(p) === value.parent) set.add(nameOf(p).toLowerCase());
    }
    return set;
  }, [folders, value.parent]);

  const draftError = mode === "create" ? localNameError(draft, siblings) : null;

  const select = (p: string) => {
    onChange({ parent: p, newName: null });
    setOpen(false);
  };

  const confirmCreate = () => {
    if (draftError) return;
    onChange({ parent: value.parent, newName: draft.trim() });
    setMode("browse");
    setOpen(false);
  };

  return (
    <div className="space-y-1.5">
      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setMode("browse");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className="h-auto min-h-10 w-full justify-between gap-2 py-2 font-normal"
          >
            <span className="flex min-w-0 items-center gap-2 text-left">
              {value.newName ? (
                <FolderPlus className="size-4 shrink-0 text-primary" />
              ) : value.parent === "/" ? (
                <HardDrive className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <Folder className="size-4 shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0">
                <span className="block truncate font-medium">{nameOf(path)}</span>
                <span className="block truncate text-xs text-muted-foreground">
                  {path}
                  {value.newName && " · new"}
                </span>
              </span>
            </span>
            <ChevronsUpDown className="size-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="w-(--radix-popover-trigger-width) min-w-[min(20rem,calc(100vw-2rem))] p-0"
          align="start"
          collisionPadding={8}
        >
          {mode === "browse" ? (
            <Command>
              <CommandInput placeholder="Search folders…" />
              <CommandList className="max-h-72">
                <CommandEmpty>
                  {folders === null && !loadError ? (
                    <span className="inline-flex items-center gap-2">
                      <Loader2 className="size-4 animate-spin" /> Loading folders…
                    </span>
                  ) : loadError ? (
                    "Couldn't load folders."
                  ) : (
                    "No folder matches."
                  )}
                </CommandEmpty>
                {folders && (
                  <CommandGroup heading="Folders">
                    {folders.map((p) => {
                      const depth = p === "/" ? 0 : p.split("/").filter(Boolean).length;
                      const selected = !value.newName && value.parent === p;
                      return (
                        <CommandItem
                          key={p}
                          value={p === "/" ? "/ my files root" : p}
                          onSelect={() => select(p)}
                          className="gap-2"
                        >
                          <span
                            aria-hidden
                            className="shrink-0"
                            style={{ width: `${Math.min(depth, 6) * 0.75}rem` }}
                          />
                          {p === "/" ? (
                            <HardDrive className="size-4 shrink-0" />
                          ) : (
                            <Folder className="size-4 shrink-0" />
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{nameOf(p)}</span>
                            {depth > 1 && (
                              <span className="block truncate text-xs text-muted-foreground">{parentOf(p)}</span>
                            )}
                          </span>
                          {selected && <Check className="size-4 shrink-0" />}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                )}
              </CommandList>
              <CommandSeparator />
              <div className="p-1">
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full justify-start gap-2 font-normal"
                  onClick={() => {
                    setDraft(value.newName ?? "");
                    setMode("create");
                  }}
                >
                  <FolderPlus className="size-4" />
                  <span className="truncate">New folder in {nameOf(value.parent)}…</span>
                </Button>
              </div>
            </Command>
          ) : (
            <form
              className="space-y-3 p-3"
              onSubmit={(e) => {
                e.preventDefault();
                confirmCreate();
              }}
            >
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setMode("browse")}
                  aria-label="Back to folders"
                >
                  <ArrowLeft />
                </Button>
                <p className="min-w-0 truncate text-sm font-medium">
                  New folder in {nameOf(value.parent)}
                </p>
              </div>
              <div className="space-y-1">
                <Input
                  autoFocus
                  value={draft}
                  maxLength={128}
                  placeholder="Folder name"
                  aria-invalid={!!draft && !!draftError}
                  aria-describedby="new-folder-hint"
                  onChange={(e) => setDraft(e.target.value)}
                />
                <p
                  id="new-folder-hint"
                  className={cn(
                    "text-xs",
                    draft && draftError ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {draft && draftError
                    ? draftError
                    : `Created as ${choicePath({ parent: value.parent, newName: draft.trim() || "…" })} when the upload starts.`}
                </p>
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => setMode("browse")}>
                  Cancel
                </Button>
                <Button type="submit" size="sm" disabled={!!draftError}>
                  Use this folder
                </Button>
              </div>
            </form>
          )}
        </PopoverContent>
      </Popover>

      <div role="status" aria-live="polite" className="flex min-h-5 items-start gap-1.5 text-xs">
        {status.state === "checking" && (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" /> Checking destination…
          </span>
        )}
        {status.state === "error" && (
          <span className="inline-flex items-center gap-1.5 text-destructive">
            <AlertCircle className="size-3.5 shrink-0" /> Couldn&apos;t verify this folder. Try again.
          </span>
        )}
        {status.state === "done" && !status.result.ok && (
          <span className="inline-flex items-start gap-1.5 text-destructive">
            <AlertCircle className="mt-px size-3.5 shrink-0" /> {status.result.message}
          </span>
        )}
        {status.state === "done" && status.result.ok && (
          <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 text-muted-foreground">
            <CircleCheck className="size-3.5 shrink-0 text-primary" />
            {status.result.willCreate ? "New folder will be created" : "You can upload here"}
            {status.result.isolated && (
              <span className="inline-flex items-center gap-1">
                · <Lock className="size-3" /> isolated
              </span>
            )}
            {status.result.dedicatedTo && <span>· dedicated to {status.result.dedicatedTo}</span>}
          </span>
        )}
        {value.newName && (
          <button
            type="button"
            onClick={() => onChange({ parent: value.parent, newName: null })}
            disabled={disabled}
            className="ml-auto inline-flex shrink-0 cursor-pointer items-center gap-1 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3" /> Don&apos;t create
          </button>
        )}
      </div>
    </div>
  );
}
