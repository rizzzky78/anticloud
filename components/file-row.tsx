"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { TableCell, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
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
  MoreHorizontal,
  Download,
  Edit2,
  FolderInput,
  Info,
  Eye,
  RefreshCw,
  Trash2,
  Lock,
  Globe,
  Settings,
  Share2,
  KeyRound,
} from "lucide-react";
import type { FileListEntry } from "@/lib/api/types";
import { formatBytes } from "@/lib/format";
import { RelativeDate } from "@/components/relative-date";
import { MimeIcon } from "@/components/file-list-types";
import { FileThumbnail } from "@/components/file-thumbnail";
import { ScanStatusBadge, scanBlockReason } from "@/components/scan-status-badge";
import { RenameDialog } from "@/components/rename-dialog";
import { MoveDialog } from "@/components/move-dialog";
import { VisibilityDialog } from "@/components/visibility-dialog";
import { ReplaceFileDialog } from "@/components/replace-file-dialog";
import { FileShareDialog } from "@/components/file-share-dialog";
import { StarButton } from "@/components/star-button";
import { softDeleteFile } from "@/actions/file-config";
import { errorMessage, unwrap } from "@/lib/result";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

interface FileRowProps {
  file: FileListEntry;
  userId: string;
  userRole: string;
  folderPaths: string[];
  onSuccess: () => void;
  isSelected?: boolean;
  onSelectChange?: (checked: boolean) => void;
  viewMode?: "list" | "grid";
  /** Single click (select); see hooks/use-file-selection. */
  onItemClick: (e: React.MouseEvent) => void;
  /** Double click (open). */
  onItemDoubleClick: () => void;
  /** This item holds the list's roving tab stop. */
  isTabStop?: boolean;
  onItemFocus?: () => void;
  onStarChange?: (starred: boolean) => void;
  /** Row of the public browser: details on `/public/[id]`, nothing that needs an account. */
  publicView?: boolean;
}

export function FileRow({
  file,
  userId,
  userRole,
  folderPaths,
  onSuccess,
  isSelected = false,
  onSelectChange,
  viewMode = "list",
  onItemClick,
  onItemDoubleClick,
  isTabStop = false,
  onItemFocus,
  onStarChange,
  publicView = false,
}: FileRowProps) {
  const detailHref = `${publicView ? "/public" : "/files"}/${file.id}`;
  const [isRenameOpen, setIsRenameOpen] = useState(false);
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [isVisibilityOpen, setIsVisibilityOpen] = useState(false);
  const [isReplaceOpen, setIsReplaceOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isShareOpen, setIsShareOpen] = useState(false);
  const [isPending, startTransition] = useTransition();
  const router = useRouter();

  const isMutateDisabled = file.isReadOnly && userRole !== "SUPERADMIN";
  const userCanManage = file.canManage;

  const handleDelete = () => {
    startTransition(async () => {
      try {
        unwrap(await softDeleteFile({ fileId: file.id }));
        toast.success("File moved to recycle bin");
        setIsDeleteOpen(false);
        onSuccess();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to delete file"));
      }
    });
  };

  const wrapWithTooltip = (
    element: React.ReactNode,
    disabled: boolean,
    reason: string,
  ) => {
    if (!disabled) return element;
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="w-full">{element}</div>
          </TooltipTrigger>
          <TooltipContent>
            <p>{reason}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  };

  /** Why the antivirus gate withholds this file's bytes from the viewer, if it does. */
  const scanReason = scanBlockReason(file.contentBlocked, file.scanStatus);
  /** Visitors of the public browser learn that a file is withheld, not why. */
  const downloadBlockedReason =
    publicView && scanReason ? "This file is not available for download right now" : scanReason;

  const dropdownMenuItems = (
    <>
      {downloadBlockedReason ? (
        wrapWithTooltip(
          <DropdownMenuItem disabled>
            <Download className="size-4 mr-2 text-muted-foreground" /> Download
          </DropdownMenuItem>,
          true,
          downloadBlockedReason,
        )
      ) : publicView && file.locked ? null : (
        <DropdownMenuItem asChild>
          <a
            href={`/api/files/${file.id}?download=1`}
            download={file.displayName}
            className="flex items-center w-full"
          >
            <Download className="size-4 mr-2 text-muted-foreground" /> Download
          </a>
        </DropdownMenuItem>
      )}
      <DropdownMenuItem asChild>
        <Link href={detailHref} className="flex items-center w-full">
          {publicView ? (
            <>
              <Info className="size-4 mr-2 text-muted-foreground" /> {file.locked ? "Unlock" : "Details"}
            </>
          ) : (
            <>
              <Settings className="size-4 mr-2 text-muted-foreground" /> Configure
            </>
          )}
        </Link>
      </DropdownMenuItem>
      {userCanManage && (
        <>
          <DropdownMenuSeparator />
          {wrapWithTooltip(
            <DropdownMenuItem
              onClick={() => setIsRenameOpen(true)}
              disabled={isMutateDisabled}
            >
              <Edit2 className="size-4 mr-2 text-muted-foreground" /> Rename
            </DropdownMenuItem>,
            isMutateDisabled,
            "This file is read-only",
          )}
          {wrapWithTooltip(
            <DropdownMenuItem
              onClick={() => setIsMoveOpen(true)}
              disabled={isMutateDisabled}
            >
              <FolderInput className="size-4 mr-2 text-muted-foreground" /> Move
            </DropdownMenuItem>,
            isMutateDisabled,
            "This file is read-only",
          )}
          <DropdownMenuItem onClick={() => setIsVisibilityOpen(true)}>
            <Eye className="size-4 mr-2 text-muted-foreground" /> Visibility
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setIsShareOpen(true)}>
            <Share2 className="size-4 mr-2 text-muted-foreground" /> Share
          </DropdownMenuItem>
          {wrapWithTooltip(
            <DropdownMenuItem
              onClick={() => setIsReplaceOpen(true)}
              disabled={isMutateDisabled}
            >
              <RefreshCw className="size-4 mr-2 text-muted-foreground" /> Replace
            </DropdownMenuItem>,
            isMutateDisabled,
            "This file is read-only",
          )}
          <DropdownMenuSeparator />
          {wrapWithTooltip(
            <DropdownMenuItem
              className="text-destructive focus:text-destructive focus:bg-destructive/10"
              onClick={() => setIsDeleteOpen(true)}
              disabled={isMutateDisabled}
            >
              <Trash2 className="size-4 mr-2" /> Delete
            </DropdownMenuItem>,
            isMutateDisabled,
            "This file is read-only",
          )}
        </>
      )}
    </>
  );

  /**
   * The name stays a real link (middle-click / "open in new tab"), but a
   * primary click only selects: the row handles it, a double-click opens.
   */
  const keepLinkForSelection = (e: React.MouseEvent) => {
    if (e.button === 0) e.preventDefault();
  };
  /** Shift-click and double-click must not select page text. */
  const noTextSelect = (e: React.MouseEvent) => {
    if (e.shiftKey || e.detail > 1) e.preventDefault();
  };
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  const itemProps = {
    "data-file-id": file.id,
    tabIndex: isTabStop ? 0 : -1,
    onClick: onItemClick,
    onDoubleClick: onItemDoubleClick,
    onMouseDown: noTextSelect,
    onFocus: (e: React.FocusEvent) => {
      if (e.target === e.currentTarget) onItemFocus?.();
    },
  };

  const gridCard = (
    <div
      {...itemProps}
      className={cn(
        "group relative flex cursor-default flex-col overflow-hidden rounded-xl border bg-card shadow-xs transition-colors outline-none select-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring/50",
        isSelected
          ? "border-primary bg-primary/5"
          : "border-border/60",
      )}
    >
      {onSelectChange && (
        <div
          onClick={stop}
          onDoubleClick={stop}
          className={cn(
            "absolute top-1 left-1 z-10 flex size-10 items-center justify-center transition-opacity",
            isSelected
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          <Checkbox
            checked={isSelected}
            onCheckedChange={(checked) => onSelectChange(!!checked)}
            aria-label={`Select ${file.displayName}`}
            className="bg-background"
          />
        </div>
      )}

      <FileThumbnail
        fileId={file.id}
        mimeType={file.mimeType}
        displayName={file.displayName}
        variant="grid"
        hasThumbnail={file.hasThumbnail}
        version={file.version}
      />

      <div className="flex items-center justify-between gap-1 bg-card py-2 pr-1 pl-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <MimeIcon mimeType={file.mimeType} className="size-4 shrink-0 text-muted-foreground" />
          <div className="flex min-w-0 flex-col">
            {/* Stretched link: middle-click opens the detail page in a new tab;
                the card itself is the focusable, selectable item. */}
            <div className="flex min-w-0 items-center gap-1.5">
              <Link
                href={detailHref}
                onClick={keepLinkForSelection}
                tabIndex={-1}
                draggable={false}
                className="truncate text-sm font-medium outline-none after:absolute after:inset-0"
                title={file.displayName}
              >
                {file.displayName}
              </Link>
              {!publicView && <ScanStatusBadge status={file.scanStatus} />}
            </div>
            <span className="truncate text-xs text-muted-foreground">
              {formatBytes(file.size)}
            </span>
          </div>
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              onClick={stop}
              onDoubleClick={stop}
              className="relative z-10 size-10 shrink-0 rounded-full hover:bg-muted md:size-8"
            >
              <MoreHorizontal className="size-4 text-muted-foreground" />
              <span className="sr-only">Actions for {file.displayName}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {dropdownMenuItems}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );

  const tableRow = (
    <TableRow
      {...itemProps}
      className="group cursor-default transition-colors outline-none select-none hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      data-state={isSelected ? "selected" : undefined}
    >
      {onSelectChange && (
        <TableCell
          className="w-11 py-0 pr-0 pl-1 sm:w-12 sm:pl-2"
          onDoubleClick={stop}
          onClick={(e) => {
            // The whole cell is the hit area, not just the 16px box.
            e.stopPropagation();
            if (e.target === e.currentTarget) onSelectChange(!isSelected);
          }}
        >
          <div
            className="flex size-10 items-center justify-center"
            onClick={(e) => {
              if (e.target === e.currentTarget) onSelectChange(!isSelected);
            }}
          >
            <Checkbox
              checked={isSelected}
              onCheckedChange={(checked) => onSelectChange(!!checked)}
              aria-label={`Select ${file.displayName}`}
            />
          </div>
        </TableCell>
      )}
      <TableCell className="py-2 pr-2 pl-2 font-medium sm:pl-3">
        <div className="flex min-w-0 items-center gap-3">
          <FileThumbnail
            fileId={file.id}
            mimeType={file.mimeType}
            displayName={file.displayName}
            variant="list"
            hasThumbnail={file.hasThumbnail}
            version={file.version}
          />
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="flex min-w-0 items-center gap-2">
              <Link
                href={detailHref}
                onClick={keepLinkForSelection}
                tabIndex={-1}
                draggable={false}
                className="truncate rounded-sm text-sm font-medium outline-none hover:underline"
                title={file.displayName}
              >
                {file.displayName}
              </Link>
              {!publicView && <ScanStatusBadge status={file.scanStatus} />}
            </div>
            <span className="truncate text-xs font-normal text-muted-foreground sm:hidden">
              {formatBytes(file.size)} · <RelativeDate iso={file.createdAt} />
              {file.visibility === "PUBLIC" && " · Public"}
            </span>
          </div>
          {!publicView && file.starred !== undefined && (
            <StarButton
              fileId={file.id}
              initialStarred={file.starred}
              onChange={onStarChange}
              className={cn(
                "size-10 shrink-0 md:size-8",
                !file.starred &&
                  "hidden opacity-0 group-hover:opacity-100 focus-visible:opacity-100 sm:inline-flex",
              )}
            />
          )}
        </div>
      </TableCell>
      <TableCell className="hidden py-2 text-muted-foreground tabular-nums sm:table-cell">
        {formatBytes(file.size)}
      </TableCell>
      <TableCell className="hidden py-2 md:table-cell">
        <div className="flex flex-wrap gap-1.5">
          {file.visibility === "PUBLIC" ? (
            <Badge
              variant="secondary"
              className="border-none bg-muted text-foreground"
            >
              <Globe className="mr-1 size-3" /> Public
            </Badge>
          ) : (
            <Badge variant="outline" className="text-muted-foreground">
              <Lock className="mr-1 size-3" /> Private
            </Badge>
          )}
          {file.hasPassword && (
            <Badge
              variant="outline"
              className="text-muted-foreground"
              title="Password protected"
            >
              <KeyRound className="size-3" />
              <span className="sr-only">Password protected</span>
            </Badge>
          )}
          {file.isReadOnly && (
            <Badge
              variant="outline"
              className="border-border bg-muted/50 text-foreground"
            >
              Read-only
            </Badge>
          )}
          {file.isMentionRestricted && (
            <Badge
              variant="secondary"
              className="border-none bg-muted text-foreground"
            >
              Gated
            </Badge>
          )}
        </div>
      </TableCell>
      <TableCell className="hidden truncate py-2 text-muted-foreground @3xl/main:table-cell">
        <RelativeDate iso={file.createdAt} />
      </TableCell>
      <TableCell
        className="w-12 py-0 pr-1 pl-0 text-right sm:w-14 sm:pr-2"
        onClick={stop}
        onDoubleClick={stop}
      >
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-10 rounded-full md:size-8"
            >
              <MoreHorizontal className="size-4" />
              <span className="sr-only">Actions for {file.displayName}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            {dropdownMenuItems}
          </DropdownMenuContent>
        </DropdownMenu>
      </TableCell>
    </TableRow>
  );

  return (
    <>
      {viewMode === "grid" ? gridCard : tableRow}

      {/* Dialogs */}
      {userCanManage && (
        <>
          <RenameDialog
            isOpen={isRenameOpen}
            onOpenChange={setIsRenameOpen}
            fileId={file.id}
            currentName={file.displayName}
            onSuccess={onSuccess}
          />
          <MoveDialog
            isOpen={isMoveOpen}
            onOpenChange={setIsMoveOpen}
            fileId={file.id}
            currentFolder={file.folderPath}
            folderPaths={folderPaths}
            onSuccess={onSuccess}
          />
          <VisibilityDialog
            isOpen={isVisibilityOpen}
            onOpenChange={setIsVisibilityOpen}
            fileId={file.id}
            currentVisibility={file.visibility}
            onSuccess={onSuccess}
          />
          <ReplaceFileDialog
            isOpen={isReplaceOpen}
            onOpenChange={setIsReplaceOpen}
            fileId={file.id}
            fileName={file.displayName}
            onSuccess={onSuccess}
          />
          <FileShareDialog
            isOpen={isShareOpen}
            onOpenChange={setIsShareOpen}
            fileId={file.id}
            file={file}
            currentUserRole={userRole}
            currentUserId={userId}
            canManageSharing={file.canManage}
            copyBlockedReason={downloadBlockedReason}
            onOpenVisibility={() => {
              setIsShareOpen(false);
              setIsVisibilityOpen(true);
            }}
            onOpenConfig={() => {
              // Lifecycle settings live on the detail page.
              router.push(detailHref);
            }}
            onSuccess={onSuccess}
          />
          <AlertDialog open={isDeleteOpen} onOpenChange={setIsDeleteOpen}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Move file to Recycle Bin?</AlertDialogTitle>
                <AlertDialogDescription>
                  Are you sure you want to move &quot;{file.displayName}&quot;
                  to the Recycle Bin? You can restore it within 30 days before
                  it is permanently hard deleted.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel disabled={isPending}>
                  Cancel
                </AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={(e) => {
                    e.preventDefault();
                    handleDelete();
                  }}
                  disabled={isPending}
                >
                  {isPending ? "Deleting..." : "Move to Recycle Bin"}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )}
    </>
  );
}
