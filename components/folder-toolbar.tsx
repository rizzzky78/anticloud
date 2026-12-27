"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ChevronDown,
  FolderInput,
  FolderLock,
  FolderPlus,
  Loader2,
  Lock,
  MoreVertical,
  Pencil,
  Share2,
  Trash2,
  UserRound,
  UsersRound,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/responsive-dialog";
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { FolderShareDialog } from "@/components/folder-share-dialog";
import {
  EMPTY_DEDICATION,
  FolderDedicationFields,
  dedicationPayload,
  type DedicationValue,
} from "@/components/folder-dedication-fields";
import {
  configureFolder,
  createFolder,
  deleteFolder,
  getFolderInfo,
  moveFolder,
  renameFolder,
  type FolderInfo,
} from "@/actions/folders";
import { unwrap } from "@/lib/result";
import { folderHref } from "@/lib/paths";
import { useChanged } from "@/hooks/use-changed";

interface FolderToolbarProps {
  currentFolderPath: string;
  folderPaths: string[];
  canUpload: boolean;
  /** Guests may upload but not own folders. */
  canCreateFolder: boolean;
  canManage: boolean;
  ownerName: string | null;
  isOwner: boolean;
}

function lastSegment(path: string) {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "/";
}

function parentOf(path: string) {
  const parts = path.split("/").filter(Boolean);
  parts.pop();
  return "/" + parts.join("/");
}

/** Folder actions for the folder currently open in the file browser. */
export function FolderToolbar({
  currentFolderPath,
  folderPaths,
  canUpload,
  canCreateFolder,
  canManage,
  ownerName,
  isOwner,
}: FolderToolbarProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const [dialog, setDialog] = useState<
    "create" | "rename" | "move" | "delete" | "share" | "configure" | null
  >(null);
  const [name, setName] = useState("");
  const [moveTarget, setMoveTarget] = useState("/");
  const [dedication, setDedication] = useState<DedicationValue>(EMPTY_DEDICATION);
  const [info, setInfo] = useState<FolderInfo | null>(null);
  const [infoVersion, setInfoVersion] = useState(0);

  // Dedication/isolation details for badges and the owner-only settings.
  if (useChanged(currentFolderPath) && currentFolderPath === "/") setInfo(null);
  useEffect(() => {
    if (currentFolderPath === "/") return;
    let cancelled = false;
    getFolderInfo({ path: currentFolderPath })
      .then(unwrap)
      .then((i) => !cancelled && setInfo(i))
      .catch(() => !cancelled && setInfo(null));
    return () => {
      cancelled = true;
    };
  }, [currentFolderPath, infoVersion]);

  const infoToValue = (i: FolderInfo | null): DedicationValue =>
    i?.dedication
      ? {
          target: { type: i.dedication.kind, id: i.dedication.id, name: i.dedication.name },
          role: i.dedication.role as DedicationValue["role"],
          isolated: i.isolated,
        }
      : { ...EMPTY_DEDICATION, isolated: i?.isolated ?? false };

  const isRoot = currentFolderPath === "/";

  // Every known folder (and its ancestors) except this one and its subtree.
  const moveTargets = Array.from(
    new Set(
      ["/", ...folderPaths].flatMap((p) => {
        const parts = p.split("/").filter(Boolean);
        return parts.map((_, i) => "/" + parts.slice(0, i + 1).join("/")).concat("/");
      }),
    ),
  )
    .filter(
      (p) =>
        p !== currentFolderPath &&
        !p.startsWith(currentFolderPath + "/") &&
        p !== parentOf(currentFolderPath),
    )
    .sort();

  const run = (fn: () => Promise<void>, fallback: string) =>
    startTransition(async () => {
      try {
        await fn();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : fallback);
      }
    });

  const goTo = (path: string) => {
    // No router.refresh() here: issued right after push it re-renders the
    // current URL and cancels the navigation. The pushed page is dynamic, so
    // it is fetched fresh anyway.
    router.push(folderHref(path, searchParams));
  };

  const submitCreate = () =>
    run(async () => {
      const isDedicated = !!dedication.target || dedication.isolated;
      const { path } = unwrap(
        await createFolder({
          parentPath: currentFolderPath,
          name,
          ...(isDedicated ? { dedication: dedicationPayload(dedication) } : {}),
        }),
      );
      toast.success(`Folder "${lastSegment(path)}" created`);
      setDialog(null);
      goTo(path);
    }, "Failed to create folder");

  const submitRename = () =>
    run(async () => {
      const { path } = unwrap(await renameFolder({ path: currentFolderPath, name }));
      toast.success("Folder renamed");
      setDialog(null);
      goTo(path);
    }, "Failed to rename folder");

  const submitMove = () =>
    run(async () => {
      const { path } = unwrap(await moveFolder({ path: currentFolderPath, newParentPath: moveTarget }));
      toast.success("Folder moved");
      setDialog(null);
      goTo(path);
    }, "Failed to move folder");

  const submitConfigure = () =>
    run(async () => {
      unwrap(await configureFolder({ path: currentFolderPath, ...dedicationPayload(dedication) }));
      toast.success("Dedicated folder settings saved");
      setDialog(null);
      setInfoVersion((v) => v + 1);
      router.refresh();
    }, "Failed to save folder settings");

  const submitDelete = () =>
    run(async () => {
      const { filesTrashed } = unwrap(await deleteFolder({ path: currentFolderPath }));
      toast.success(
        `Folder deleted${filesTrashed ? ` · ${filesTrashed} file(s) moved to the Recycle Bin` : ""}`,
      );
      setDialog(null);
      goTo(parentOf(currentFolderPath));
    }, "Failed to delete folder");

  return (
    <div className="flex flex-wrap items-center gap-2">
      {!isRoot && ownerName && !isOwner && (
        <Badge variant="outline" className="max-w-full gap-1 font-normal">
          <UserRound className="size-3 shrink-0" />
          <span className="truncate">Owned by {ownerName}</span>
        </Badge>
      )}

      {info?.dedication && (
        <Badge variant="secondary" className="max-w-full gap-1 font-normal">
          {info.dedication.kind === "group" ? (
            <UsersRound className="size-3 shrink-0" />
          ) : (
            <UserRound className="size-3 shrink-0" />
          )}
          <span className="truncate">Dedicated to {info.dedication.name}</span>
        </Badge>
      )}
      {(info?.isolated || info?.insideIsolated) && (
        <Badge
          variant="outline"
          className="gap-1 font-normal"
          title="Only members of the isolated folder can see what is inside"
        >
          <Lock className="size-3 shrink-0" /> Isolated
        </Badge>
      )}

      {canUpload && canCreateFolder && (
        <Button
          variant="outline"
          size="sm"
          className="max-md:h-10"
          onClick={() => {
            setName("");
            setDedication(EMPTY_DEDICATION);
            setDialog("create");
          }}
        >
          <FolderPlus className="size-4 mr-1.5" /> New folder
        </Button>
      )}

      {!isRoot && canManage && (
        <>
          <Button
            variant="outline"
            size="sm"
            className="max-md:h-10"
            aria-label="Share folder"
            onClick={() => setDialog("share")}
          >
            <Share2 className="size-4 mr-1.5" /> Share
            <span className="hidden sm:inline">&nbsp;folder</span>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="size-10 border md:size-8"
                title="Folder actions"
                aria-label="Folder actions"
              >
                <MoreVertical className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem
                onClick={() => {
                  setName(lastSegment(currentFolderPath));
                  setDialog("rename");
                }}
              >
                <Pencil className="size-4 mr-2" /> Rename
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => {
                  setMoveTarget(moveTargets[0] ?? "/");
                  setDialog("move");
                }}
              >
                <FolderInput className="size-4 mr-2" /> Move
              </DropdownMenuItem>
              {info?.canConfigure && (
                <DropdownMenuItem
                  onClick={() => {
                    setDedication(infoToValue(info));
                    setDialog("configure");
                  }}
                >
                  <FolderLock className="size-4 mr-2" /> Dedicated settings
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="text-destructive focus:text-destructive"
                onClick={() => setDialog("delete")}
              >
                <Trash2 className="size-4 mr-2" /> Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}

      <Dialog
        open={dialog === "create" || dialog === "rename"}
        onOpenChange={(open) => !open && setDialog(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialog === "create" ? "New folder" : "Rename folder"}</DialogTitle>
            <DialogDescription>
              {dialog === "create"
                ? `Create a folder inside ${isRoot ? "your files" : lastSegment(currentFolderPath)}. You will own it.`
                : "Files inside keep their access settings."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="folder-name">Name</Label>
            <Input placeholder="e.g. Project reports"
              id="folder-name"
              value={name}
              maxLength={128}
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && name.trim()) {
                  dialog === "create" ? submitCreate() : submitRename();
                }
              }}
            />
          </div>
          {dialog === "create" && (
            <Collapsible defaultOpen={false}>
              <CollapsibleTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="group -ml-2 gap-1.5 text-muted-foreground"
                >
                  <FolderLock className="size-4" /> Dedicated folder (optional)
                  <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" />
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-2">
                <FolderDedicationFields value={dedication} onChange={setDedication} disabled={isPending} />
              </CollapsibleContent>
            </Collapsible>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)} disabled={isPending}>
              Cancel
            </Button>
            <Button
              onClick={dialog === "create" ? submitCreate : submitRename}
              disabled={isPending || !name.trim()}
            >
              {isPending ? <Loader2 className="size-4 animate-spin" /> : dialog === "create" ? "Create" : "Rename"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === "configure"} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Dedicated folder settings</DialogTitle>
            <DialogDescription>
              Assign &quot;{lastSegment(currentFolderPath)}&quot; to a person or group and choose who
              else can see it. Only the folder owner and superadmins can change this.
            </DialogDescription>
          </DialogHeader>
          <FolderDedicationFields value={dedication} onChange={setDedication} disabled={isPending} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)} disabled={isPending}>
              Cancel
            </Button>
            <Button onClick={submitConfigure} disabled={isPending}>
              {isPending ? <Loader2 className="size-4 animate-spin" /> : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog === "move"} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Move folder</DialogTitle>
            <DialogDescription>
              Move &quot;{lastSegment(currentFolderPath)}&quot; and everything inside it.
            </DialogDescription>
          </DialogHeader>
          <Select value={moveTarget} onValueChange={setMoveTarget}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {moveTargets.map((p) => (
                <SelectItem key={p} value={p}>
                  {p === "/" ? "/ (root)" : p}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDialog(null)} disabled={isPending}>
              Cancel
            </Button>
            <Button onClick={submitMove} disabled={isPending || moveTargets.length === 0}>
              {isPending ? <Loader2 className="size-4 animate-spin" /> : "Move"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={dialog === "delete"} onOpenChange={(open) => !open && setDialog(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete folder?</AlertDialogTitle>
            <AlertDialogDescription>
              Every file in &quot;{lastSegment(currentFolderPath)}&quot; and its subfolders moves to
              the Recycle Bin, and the folder&apos;s shares are removed.
              {info?.isolated &&
                " The isolation goes with the folder, so its public files become private."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={(e) => {
                e.preventDefault();
                submitDelete();
              }}
              disabled={isPending}
            >
              {isPending ? "Deleting..." : "Delete folder"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {!isRoot && canManage && (
        <FolderShareDialog
          path={currentFolderPath}
          open={dialog === "share"}
          onOpenChange={(open) => setDialog(open ? "share" : null)}
        />
      )}
    </div>
  );
}
