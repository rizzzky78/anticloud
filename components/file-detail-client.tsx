"use client";

import { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatBytes, formatRelativeDate, isPast } from "@/lib/format";
import { isAlreadyCompressed } from "@/lib/compression";
import { MimeIcon } from "@/components/file-list-types";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  ArrowLeft,
  Edit2,
  FolderInput,
  Eye,
  RefreshCw,
  Download,
  Trash2,
  Settings,
  Globe,
  Lock,
  FileText,
  User,
  HardDrive,
  Calendar,
  Share2,
  Info,
  CornerUpLeft,
  ChevronRight,
  MoreVertical,
  AlertTriangle,
  FileUp,
  History,
  KeyRound,
  ExternalLink,
  ShieldAlert,
} from "lucide-react";
import { RenameDialog } from "@/components/rename-dialog";
import { MoveDialog } from "@/components/move-dialog";
import { VisibilityDialog } from "@/components/visibility-dialog";
import { ReplaceFileDialog } from "@/components/replace-file-dialog";
import { FileConfigPanel } from "@/components/file-config-panel";
import { FileTags } from "@/components/file-tags";
import { FileMentions } from "@/components/file-mentions";
import { FileNotePanel } from "@/components/file-note-panel";
import { FilePreview, FilePreviewActions, canPreview } from "@/components/file-preview";
import { NoteHistoryDialog } from "@/components/note-history";
import { FileShareTabs } from "@/components/file-share-dialog";
import { FileVersionsPanel } from "@/components/file-versions-panel";
import { StarButton } from "@/components/star-button";
import { FileIntegrity } from "@/components/file-integrity";
import { FileDrivePanel } from "@/components/file-drive-panel";
import { softDeleteFile, recoverFile } from "@/actions/file-config";
import { compress, promoteDerivative } from "@/actions/compress";
import { errorMessage, unwrap } from "@/lib/result";
import { useJobs } from "@/components/jobs-context";
import type { FileMetaRecord, ScanBlock } from "@/lib/api/types";
import { getScanStatus } from "@/actions/scan-status";
import {
  ScanBlockedAction,
  ScanStatusBadge,
  scanBlockReason,
} from "@/components/scan-status-badge";
import { toast } from "sonner";

export interface DerivedFile {
  id: string;
  displayName: string;
  size: string;
  mimeType: string;
  createdAt: string;
}

/** Pending-scan polling: every 5 s, giving up after 10 minutes. */
const SCAN_POLL_MS = 5_000;
const SCAN_POLL_LIMIT = 120;

interface MentionedUser {
  id: string;
  name: string;
  email: string;
  image: string | null;
  username: string | null;
}

interface FileDetailClientProps {
  file: FileMetaRecord;
  ownerName: string;
  user: {
    id: string;
    role: string;
    email: string;
    name: string;
  };
  folderPaths: string[];
  initialTags: string[];
  initialMentions: MentionedUser[];
  permissionLevel: string;
  initialStarred?: boolean;
  initialDerivatives?: DerivedFile[];
  initialParentFile?: DerivedFile | null;
  /** Antivirus gate for this viewer, computed on the server with `scanBlock`. */
  scanBlocked?: ScanBlock;
}

export function FileDetailClient({
  file,
  ownerName,
  user,
  folderPaths,
  initialTags,
  initialMentions,
  permissionLevel,
  initialStarred = false,
  initialDerivatives = [],
  initialParentFile = null,
  scanBlocked = null,
}: FileDetailClientProps) {
  const router = useRouter();
  const blockedReason = scanBlockReason(scanBlocked, file.scanStatus);
  const [isPending, startTransition] = useTransition();

  const { addJob } = useJobs();
  const [isCompressing, setIsCompressing] = useState(false);
  const [isPromoting, setIsPromoting] = useState<string | null>(null);

  const derivatives = initialDerivatives;
  const parentFile = initialParentFile;

  // Dialog & panel states
  const [isRenameOpen, setIsRenameOpen] = useState(false);
  const [isMoveOpen, setIsMoveOpen] = useState(false);
  const [isVisibilityOpen, setIsVisibilityOpen] = useState(false);
  const [isReplaceOpen, setIsReplaceOpen] = useState(false);
  const [isConfigOpen, setIsConfigOpen] = useState(false);
  const [isDeleteOpen, setIsDeleteOpen] = useState(false);
  const [isHistoryOpen, setIsHistoryOpen] = useState(false);

  const isMutateDisabled = file.isReadOnly && user.role !== "SUPERADMIN";
  // Manage rights come from the server-resolved level (owner, grant, or
  // moderating admin). Settings stay open to every manager, so the owner of a
  // read-only file can lift the lock; the lock only blocks content actions.
  const isManager = permissionLevel === "ADMIN" || permissionLevel === "SUPERADMIN";
  const userCanManage = isManager && !isMutateDisabled;
  // Editors may upload new versions / restore history but not manage the file.
  const userCanEdit =
    (isManager || permissionLevel === "EDITOR") && !isMutateDisabled;
  const isSoftDeleted = !!file.deletedAt;
  const isExpired = !!file.expiresAt && isPast(file.expiresAt);
  /** Content of a deleted or expired file is not served, whoever asks. */
  const downloadBlockedReason = isSoftDeleted
    ? "Restore this file to download it"
    : isExpired
      ? "This file has expired"
      : blockedReason;
  /** Same rule as the server: editors, managers and mentioned people may write the note and tag. */
  const canContribute =
    isManager ||
    permissionLevel === "EDITOR" ||
    initialMentions.some((mention) => mention.id === user.id);

  // Note history view restricted to owner and admin/superadmin
  const canViewNoteHistory =
    permissionLevel === "SUPERADMIN" ||
    permissionLevel === "ADMIN" ||
    file.ownerId === user.id;

  const handleRefresh = () => {
    router.refresh();
  };

  /**
   * While the current content is being scanned, poll its status and reload
   * the page data once a verdict lands, so a block or an unblock shows
   * without a manual refresh. Requests never overlap: the next poll is
   * scheduled only after the previous one returned.
   */
  useEffect(() => {
    if (file.scanStatus !== "PENDING" || file.deletedAt) return;
    let cancelled = false;
    let polls = 0;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      polls += 1;
      try {
        const { scanStatus } = unwrap(await getScanStatus({ fileId: file.id }));
        if (cancelled) return;
        if (scanStatus !== "PENDING") {
          router.refresh();
          return;
        }
      } catch {
        /** A transient failure keeps polling until the time limit. */
      }
      if (!cancelled && polls < SCAN_POLL_LIMIT) timer = setTimeout(poll, SCAN_POLL_MS);
    };
    timer = setTimeout(poll, SCAN_POLL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [file.id, file.version, file.scanStatus, file.deletedAt, router]);

  const handleDelete = () => {
    startTransition(async () => {
      try {
        unwrap(await softDeleteFile({ fileId: file.id }));
        toast.success("File moved to recycle bin");
        setIsDeleteOpen(false);
        router.push("/files");
      } catch (err) {
        toast.error(errorMessage(err, "Failed to delete file"));
      }
    });
  };

  const handleRecover = () => {
    startTransition(async () => {
      try {
        unwrap(await recoverFile({ fileId: file.id }));
        toast.success("File recovered successfully");
        router.refresh();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to recover file"));
      }
    });
  };

  const handleCompress = async () => {
    setIsCompressing(true);
    const toastId = toast.loading("Queueing compression job...");
    try {
      const { jobId } = unwrap(await compress({ fileId: file.id }));
      addJob(jobId);
      toast.success("Compression job enqueued!", {
        id: toastId,
        description: "You can track the job progress in your tasks console.",
      });
    } catch (err) {
      toast.error(errorMessage(err, "Failed to start compression"), {
        id: toastId,
      });
    } finally {
      setIsCompressing(false);
    }
  };

  const handlePromote = async (derivativeId: string) => {
    setIsPromoting(derivativeId);
    const toastId = toast.loading("Swapping files to make canonical...");
    try {
      unwrap(await promoteDerivative({ derivativeId }));
      toast.success("File promoted to canonical!", { id: toastId });
      router.refresh();
    } catch (err) {
      toast.error(errorMessage(err, "Failed to promote file"), { id: toastId });
    } finally {
      setIsPromoting(null);
    }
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

  // Expiry date formatter helper
  const getExpiresText = () => {
    if (!file.expiresAt) return null;
    if (isPast(file.expiresAt)) return "Expired";
    return `Expires: ${new Date(file.expiresAt).toLocaleDateString()}`;
  };

  const expiresText = getExpiresText();

  return (
    <div className="flex w-full min-w-0 flex-1 flex-col gap-5 sm:gap-6">
      {/* Soft deleted warning banner */}
      {isSoftDeleted && (
        <div role="status" className="flex flex-col items-start justify-between gap-3 rounded-xl border border-border bg-muted/50 p-4 text-muted-foreground sm:flex-row sm:items-center sm:gap-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="size-5 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-sm">
                This file is in the Recycle Bin
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Deleted on {new Date(file.deletedAt!).toLocaleDateString()}{" "}
                (Grace period: 30 days before permanent wipe).
              </p>
            </div>
          </div>
          {user.role === "SUPERADMIN" && (
            <Button
              variant="outline"
              size="sm"
              className="border-border hover:bg-accent hover:text-accent-foreground"
              onClick={handleRecover}
              disabled={isPending}
            >
              <CornerUpLeft className="size-4 mr-2" /> Recover File
            </Button>
          )}
        </div>
      )}

      {file.scanStatus === "INFECTED" && (
        <Alert variant="destructive">
          <ShieldAlert />
          <AlertTitle>Blocked by the antivirus scanner</AlertTitle>
          <AlertDescription>
            <p>
              This file matched a malware signature and can&apos;t be downloaded,
              previewed or shared.
              {file.scanSignature && (
                <>
                  {" "}Signature:{" "}
                  <code className="rounded bg-destructive/10 px-1 py-0.5 font-mono text-xs break-all">
                    {file.scanSignature}
                  </code>
                </>
              )}
            </p>
          </AlertDescription>
        </Alert>
      )}

      {/* Navigation Breadcrumb & Back */}
      <nav
        aria-label="Location"
        className="-my-2 flex min-w-0 items-center gap-2 text-sm text-muted-foreground"
      >
        <Link
          href={`/files?folderPath=${encodeURIComponent(file.folderPath)}`}
          className="-ml-1 flex min-h-10 shrink-0 items-center gap-1.5 rounded-md px-1 transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ArrowLeft className="size-3.5" /> Back
          <span className="hidden sm:inline">&nbsp;to Files</span>
        </Link>
        <ChevronRight className="size-3 shrink-0 text-muted-foreground/50" />
        <span className="min-w-0 truncate font-mono text-xs">
          {file.folderPath}
        </span>
      </nav>

      {/* Detail Header */}
      <div className="flex flex-col gap-4 border-b pb-5 sm:pb-6 @3xl/main:flex-row @3xl/main:items-start @3xl/main:justify-between">
        <div className="min-w-0 space-y-3">
          <div className="flex items-start gap-3">
            <div className="hidden shrink-0 rounded-xl border bg-muted/80 p-2.5 text-muted-foreground sm:block">
              <MimeIcon mimeType={file.mimeType} className="size-6 shrink-0" />
            </div>
            <div className="space-y-1 min-w-0">
              <h1
                className="line-clamp-2 text-xl font-semibold tracking-tight break-all sm:text-2xl sm:break-words"
                title={file.displayName}
              >
                {file.displayName}
              </h1>
              <p className="text-xs text-muted-foreground font-mono truncate">
                {file.id}
              </p>
            </div>
          </div>

          {/* Badges row */}
          <div className="flex flex-wrap gap-2">
            <ScanStatusBadge status={file.scanStatus} />
            {file.visibility === "PUBLIC" ? (
              <Badge
                variant="secondary"
                className="bg-muted text-foreground border-none"
              >
                <Globe className="size-3 mr-1" /> Public
              </Badge>
            ) : (
              <Badge variant="outline" className="text-muted-foreground">
                <Lock className="size-3 mr-1" /> Private
              </Badge>
            )}
            {file.hasPassword && (
              <Badge
                variant="secondary"
                className="bg-muted text-foreground border-none"
              >
                <KeyRound className="size-3 mr-1" /> Password
              </Badge>
            )}
            {file.isReadOnly && (
              <Badge
                variant="outline"
                className="border-border text-foreground bg-muted/50"
              >
                Read-only
              </Badge>
            )}
            {file.isMentionRestricted && (
              <Badge
                variant="secondary"
                className="bg-muted text-foreground border-none"
              >
                Gated
              </Badge>
            )}
            {expiresText && (
              <Badge
                variant="secondary"
                className="bg-muted text-foreground border-none"
              >
                <Calendar className="size-3 mr-1" /> {expiresText}
              </Badge>
            )}
          </div>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-2 @3xl/main:shrink-0 @3xl/main:justify-end">
          {!isSoftDeleted && (
            <StarButton
              fileId={file.id}
              initialStarred={initialStarred}
              className="size-10 border"
            />
          )}

          {/* Download button - always shown, disabled in the recycle bin or while the antivirus gate blocks it */}
          {downloadBlockedReason ? (
            <ScanBlockedAction reason={downloadBlockedReason}>
              <Button disabled className="shadow-xs">
                <Download className="size-4 mr-2" /> Download
              </Button>
            </ScanBlockedAction>
          ) : (
            <Button asChild className="shadow-xs">
              <a href={`/api/files/${file.id}?download=1`} download={file.displayName}>
                <Download className="size-4 mr-2" /> Download
              </a>
            </Button>
          )}

          {/* Editors (non-managers) can upload a new version */}
          {userCanEdit && !userCanManage && !isSoftDeleted && (
            <Button variant="outline" onClick={() => setIsReplaceOpen(true)}>
              <FileUp className="size-4 mr-2" /> New version
            </Button>
          )}

          {/* Config Lifecycle settings button */}
          {isManager && !isSoftDeleted && (
            <Button
              variant="outline"
              onClick={() => setIsConfigOpen(true)}
              aria-label="Configure file"
            >
              <Settings className="size-4 sm:mr-2" />
              <span className="hidden sm:inline">Configure</span>
            </Button>
          )}

          {/* Mutating Dropdown Actions */}
          {isManager && !isSoftDeleted && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-10 border"
                  aria-label="More file actions"
                >
                  <MoreVertical className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                {wrapWithTooltip(
                  <DropdownMenuItem
                    onClick={() => setIsRenameOpen(true)}
                    disabled={isMutateDisabled}
                  >
                    <Edit2 className="size-4 mr-2" /> Rename
                  </DropdownMenuItem>,
                  isMutateDisabled,
                  "File is read-only",
                )}
                {wrapWithTooltip(
                  <DropdownMenuItem
                    onClick={() => setIsMoveOpen(true)}
                    disabled={isMutateDisabled}
                  >
                    <FolderInput className="size-4 mr-2" /> Move
                  </DropdownMenuItem>,
                  isMutateDisabled,
                  "File is read-only",
                )}
                <DropdownMenuItem onClick={() => setIsVisibilityOpen(true)}>
                  <Eye className="size-4 mr-2" /> Visibility
                </DropdownMenuItem>
                {wrapWithTooltip(
                  <DropdownMenuItem
                    onClick={() => setIsReplaceOpen(true)}
                    disabled={isMutateDisabled}
                  >
                    <RefreshCw className="size-4 mr-2" /> Upload new version
                  </DropdownMenuItem>,
                  isMutateDisabled,
                  "File is read-only",
                )}
                <DropdownMenuSeparator />
                {wrapWithTooltip(
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive focus:bg-destructive/10"
                    onClick={() => setIsDeleteOpen(true)}
                    disabled={isMutateDisabled}
                  >
                    <Trash2 className="size-4 mr-2" /> Delete File
                  </DropdownMenuItem>,
                  isMutateDisabled,
                  "File is read-only",
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      {/* Main double column grid */}
      <div className="grid grid-cols-1 items-start gap-6 @3xl/main:grid-cols-4">
        {/* Left Side: Tabs area (Overview / Notes / Sharing) */}
        <div className="min-w-0 space-y-6 @3xl/main:col-span-3">
          <Tabs defaultValue="overview" className="w-full">
            <TabsList className="mb-4 w-full sm:w-auto">
              <TabsTrigger value="overview">Overview</TabsTrigger>
              <TabsTrigger value="notes">Notes</TabsTrigger>
              <TabsTrigger value="sharing">Sharing</TabsTrigger>
              <TabsTrigger value="versions">Versions</TabsTrigger>
            </TabsList>

            {/* Overview tab */}
            <TabsContent value="overview" className="space-y-6 outline-hidden">
              {/* Preview Container */}
              <Card className="overflow-hidden">
                <CardHeader className="flex flex-row items-center justify-between gap-2 border-b py-3">
                  <CardTitle className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
                    File Preview
                  </CardTitle>
                  {!isSoftDeleted && canPreview(file.mimeType, file.displayName, file.size) && (
                    downloadBlockedReason ? (
                      <ScanBlockedAction reason={downloadBlockedReason}>
                        <Button variant="ghost" size="icon-sm" disabled aria-label="Open preview">
                          <ExternalLink />
                        </Button>
                      </ScanBlockedAction>
                    ) : (
                      <FilePreviewActions
                        fileId={file.id}
                        version={file.version}
                        name={file.displayName}
                        mimeType={file.mimeType}
                        size={file.size}
                      />
                    )
                  )}
                </CardHeader>
                <CardContent className="flex min-h-48 flex-col justify-center p-3 sm:min-h-[300px] sm:p-4">
                  {isSoftDeleted ? (
                    <div className="flex flex-col items-center justify-center text-center p-6 text-muted-foreground">
                      <AlertTriangle className="size-10 text-muted-foreground mb-2" />
                      <p className="text-sm font-medium">Preview Unavailable</p>
                      <p className="text-xs mt-1">
                        This file is currently in the recycle bin.
                      </p>
                    </div>
                  ) : downloadBlockedReason ? (
                    <div className="flex flex-col items-center justify-center text-center p-6 text-muted-foreground">
                      <ShieldAlert className="size-10 text-muted-foreground mb-2" />
                      <p className="text-sm font-medium">Preview Unavailable</p>
                      <p className="text-xs mt-1">{downloadBlockedReason}.</p>
                    </div>
                  ) : (
                    <FilePreview
                      key={file.version}
                      fileId={file.id}
                      version={file.version}
                      name={file.displayName}
                      mimeType={file.mimeType}
                      size={file.size}
                    />
                  )}
                </CardContent>
              </Card>

              {/* Metadata Info Grid */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 @5xl/main:grid-cols-3">
                <Card>
                  <CardContent className="flex items-center gap-3 p-3.5 sm:p-4">
                    <User className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">
                        Owner
                      </p>
                      <p className="text-sm font-medium truncate">
                        {ownerName}
                      </p>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardContent className="flex items-center gap-3 p-3.5 sm:p-4">
                    <HardDrive className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">
                        Size
                      </p>
                      <p className="text-sm font-medium">
                        {formatBytes(file.size)}
                      </p>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardContent className="flex items-center gap-3 p-3.5 sm:p-4">
                    <FileText className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">
                        MIME Type
                      </p>
                      <p
                        className="text-sm font-medium truncate"
                        title={file.mimeType}
                      >
                        {file.mimeType}
                      </p>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardContent className="flex items-center gap-3 p-3.5 sm:p-4">
                    <Calendar className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">
                        Created
                      </p>
                      <p className="text-sm font-medium">
                        {formatRelativeDate(file.createdAt)}
                      </p>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardContent className="flex items-center gap-3 p-3.5 sm:p-4">
                    <Calendar className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">
                        Last Modified
                      </p>
                      <p className="text-sm font-medium">
                        {formatRelativeDate(file.updatedAt)}
                      </p>
                    </div>
                  </CardContent>
                </Card>

                <Card>
                  <CardContent className="flex items-center gap-3 p-3.5 sm:p-4">
                    <FolderInput className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-muted-foreground">
                        Virtual Path
                      </p>
                      <p
                        className="text-sm font-medium truncate"
                        title={file.folderPath}
                      >
                        {file.folderPath}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              </div>

              {/* Compression & Derivatives Card */}
              <Card className="mt-6">
                <CardHeader className="py-4 border-b">
                  <CardTitle className="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold">
                    <span>Compression &amp; derived versions</span>
                    {parentFile && (
                      <Badge
                        variant="outline"
                        className="bg-muted text-foreground"
                      >
                        Derived Version
                      </Badge>
                    )}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-4 p-4 sm:p-5">
                  {parentFile && (
                    <div className="flex items-center justify-between gap-4 p-3 rounded-lg border bg-muted/20">
                      <div className="space-y-0.5">
                        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                          Original Source File
                        </p>
                        <Link
                          href={`/files/${parentFile.id}`}
                          className="text-sm font-medium hover:underline text-primary"
                        >
                          {parentFile.displayName}
                        </Link>
                        <p className="text-xs text-muted-foreground">
                          {formatBytes(parentFile.size)} • {parentFile.mimeType}
                        </p>
                      </div>
                    </div>
                  )}

                  {!isSoftDeleted && (
                    <FileIntegrity
                      fileId={file.id}
                      version={file.version ?? 1}
                      scan={{
                        status: file.scanStatus ?? null,
                        engine: file.scanEngine ?? null,
                        scannedAt: file.scannedAt ?? null,
                      }}
                    />
                  )}

                  {!isSoftDeleted && (
                    <FileDrivePanel
                      fileId={file.id}
                      version={file.version ?? 1}
                      name={file.displayName}
                    />
                  )}

                  {derivatives.length > 0 && (
                    <div className="space-y-3">
                      <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        Derived Versions
                      </p>
                      <ScrollArea className="-m-1 max-h-96">
                      <div className="space-y-2.5 p-1">
                        {derivatives.map((d) => {
                          const originalSize = BigInt(file.size);
                          const compressedSize = BigInt(d.size);
                          const ratio =
                            originalSize > 0
                              ? Math.round(
                                  (1 -
                                    Number(compressedSize) /
                                      Number(originalSize)) *
                                    100,
                                )
                              : 0;
                          return (
                            <div
                              key={d.id}
                              className="flex flex-col gap-3 rounded-lg border bg-card p-3.5 shadow-xs sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <Link
                                  href={`/files/${d.id}`}
                                  className="text-sm font-medium hover:underline text-foreground block truncate"
                                >
                                  {d.displayName}
                                </Link>
                                <p className="text-xs text-muted-foreground">
                                  {formatBytes(compressedSize.toString())} •{" "}
                                  {d.mimeType} •{" "}
                                  <span className="font-semibold text-foreground">
                                    {ratio > 0
                                      ? `${ratio}% smaller`
                                      : ratio < 0
                                        ? `${-ratio}% larger`
                                        : "Same size"}
                                  </span>
                                </p>
                              </div>
                              {userCanManage && (
                                <Button
                                  variant="outline"
                                  size="xs"
                                  onClick={() => handlePromote(d.id)}
                                  disabled={
                                    isPromoting !== null || isCompressing
                                  }
                                  className="h-9 shrink-0 cursor-pointer self-start text-xs sm:h-8 sm:self-auto"
                                >
                                  {isPromoting === d.id
                                    ? "Promoting..."
                                    : "Make Canonical"}
                                </Button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      </ScrollArea>
                    </div>
                  )}

                  {!parentFile && isManager && !isAlreadyCompressed(file.mimeType) && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-2">
                      <div className="space-y-0.5">
                        <p className="text-xs font-semibold text-muted-foreground uppercase">
                          Non-Destructive Gzip Compression
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Creates a smaller gzip copy next to this file. The
                          original stays, so both count toward storage.
                        </p>
                      </div>
                      <ScanBlockedAction reason={blockedReason} className="self-start sm:self-center">
                        <Button
                          onClick={handleCompress}
                          disabled={
                            isCompressing ||
                            isPromoting !== null ||
                            isMutateDisabled ||
                            !!blockedReason
                          }
                          className="self-start sm:self-center cursor-pointer shadow-xs gap-1.5"
                        >
                          {isCompressing ? (
                            <>
                              <span className="size-3 animate-spin border-2 border-current border-t-transparent rounded-full" />
                              Queueing...
                            </>
                          ) : (
                            "Compress File"
                          )}
                        </Button>
                      </ScanBlockedAction>
                    </div>
                  )}
                  {!parentFile && isManager && isAlreadyCompressed(file.mimeType) && (
                    <p className="text-xs text-muted-foreground italic bg-muted/20 p-3 rounded-lg">
                      This file type is already compressed, so a gzip copy would not be smaller.
                    </p>
                  )}
                </CardContent>
              </Card>
            </TabsContent>

            {/* Notes tab */}
            <TabsContent value="notes" className="outline-hidden space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 p-3">
                <div className="space-y-0.5">
                  <h3 className="text-xs font-semibold text-foreground">
                    Collaborative Notes
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Shared editing for this document. Ctrl+S to save.
                  </p>
                </div>
                {canViewNoteHistory && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setIsHistoryOpen(true)}
                  >
                    <History className="size-3 mr-1.5" /> Note History
                  </Button>
                )}
              </div>
              <FileNotePanel
                fileId={file.id}
                canViewHistory={false} // Using our dedicated dialog instead of nested tab
                isReadOnly={file.isReadOnly || isSoftDeleted}
                canEdit={canContribute}
                className="w-full"
              />
            </TabsContent>

            {/* Sharing tab */}
            <TabsContent value="sharing" className="outline-hidden">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold flex items-center gap-2">
                    <Share2 className="size-4 text-primary" /> File Access &
                    Sharing
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <FileShareTabs
                    fileId={file.id}
                    file={file}
                    currentUserRole={user.role}
                    currentUserId={user.id}
                    canManageSharing={isManager && !isSoftDeleted}
                    onOpenVisibility={() => setIsVisibilityOpen(true)}
                    onOpenConfig={() => setIsConfigOpen(true)}
                    onSuccess={handleRefresh}
                    copyBlockedReason={blockedReason}
                  />
                </CardContent>
              </Card>
            </TabsContent>

            <TabsContent value="versions" className="outline-hidden">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base font-semibold flex items-center gap-2">
                    <History className="size-4 text-primary" /> Version History
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <FileVersionsPanel
                    fileId={file.id}
                    currentVersion={file.version ?? 1}
                    currentSize={file.size}
                    currentUpdatedAt={file.contentUpdatedAt ?? file.updatedAt}
                    canEdit={userCanEdit && !isSoftDeleted}
                    canDelete={userCanManage && !isSoftDeleted}
                    onChanged={handleRefresh}
                  />
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        </div>

        {/* Right Side: Collaboration Side-Panel (Tags & Mentions) */}
        <div className="min-w-0 space-y-6 @3xl/main:col-span-1 @3xl/main:mt-14">
          <Card>
            <CardHeader className="py-4 border-b">
              <CardTitle className="text-sm font-semibold flex items-center gap-1.5">
                Collaboration
              </CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-6 divide-y *:pt-6 first:*:pt-0">
              <FileTags
                fileId={file.id}
                initialTags={initialTags}
                isReadOnly={file.isReadOnly || isSoftDeleted}
                canEdit={canContribute}
              />
              <FileMentions
                fileId={file.id}
                initialMentions={initialMentions}
                isMentionRestricted={file.isMentionRestricted}
                canManageMentions={canViewNoteHistory && !isSoftDeleted}
              />
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Dialogs */}
      {isManager && !isSoftDeleted && (
        <>
          <RenameDialog
            isOpen={isRenameOpen}
            onOpenChange={setIsRenameOpen}
            fileId={file.id}
            currentName={file.displayName}
            onSuccess={handleRefresh}
          />
          <MoveDialog
            isOpen={isMoveOpen}
            onOpenChange={setIsMoveOpen}
            fileId={file.id}
            currentFolder={file.folderPath}
            folderPaths={folderPaths}
            onSuccess={handleRefresh}
          />
          <VisibilityDialog
            isOpen={isVisibilityOpen}
            onOpenChange={setIsVisibilityOpen}
            fileId={file.id}
            currentVisibility={file.visibility as "PUBLIC" | "PRIVATE"}
            onSuccess={handleRefresh}
          />
          <FileConfigPanel
            isOpen={isConfigOpen}
            onOpenChange={setIsConfigOpen}
            file={file}
            userRole={user.role}
            onSuccess={handleRefresh}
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

      {userCanEdit && !isSoftDeleted && (
        <ReplaceFileDialog
          isOpen={isReplaceOpen}
          onOpenChange={setIsReplaceOpen}
          fileId={file.id}
          fileName={file.displayName}
          onSuccess={handleRefresh}
        />
      )}

      {/* Standalone History Dialog for Owner/Admin */}
      {canViewNoteHistory && (
        <NoteHistoryDialog
          fileId={file.id}
          isOpen={isHistoryOpen}
          onOpenChange={setIsHistoryOpen}
          canView={canViewNoteHistory}
        />
      )}
    </div>
  );
}
