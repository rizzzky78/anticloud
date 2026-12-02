"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { formatBytes, formatRelativeDate } from "@/lib/format";
import { isAdminOrAbove } from "@/lib/ui-access";
import { getFileIcon } from "@/components/file-list-types";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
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
} from "lucide-react";
import { RenameDialog } from "@/components/rename-dialog";
import { MoveDialog } from "@/components/move-dialog";
import { VisibilityDialog } from "@/components/visibility-dialog";
import { ReplaceFileDialog } from "@/components/replace-file-dialog";
import { FileConfigPanel } from "@/components/file-config-panel";
import { FileTags } from "@/components/file-tags";
import { FileMentions } from "@/components/file-mentions";
import { FileNotePanel } from "@/components/file-note-panel";
import { TextFilePreview } from "@/components/text-file-preview";
import {
  ImageViewer,
  VideoPlayer,
  AudioPlayer,
} from "@/components/file-media-viewer";
import { NoteHistoryDialog } from "@/components/note-history";
import { FileShareTabs } from "@/components/file-share-dialog";
import { FileVersionsPanel } from "@/components/file-versions-panel";
import { StarButton } from "@/components/star-button";
import { FileIntegrity } from "@/components/file-integrity";
import { FileDrivePanel } from "@/components/file-drive-panel";
import { softDeleteFile, recoverFile } from "@/actions/file-config";
import { compress, promoteDerivative } from "@/actions/compress";
import { unwrap } from "@/lib/result";
import { useJobs } from "@/components/jobs-context";
import { FileMetaRecord } from "@/lib/file-meta";
import { toast } from "sonner";

export interface DerivedFile {
  id: string;
  displayName: string;
  size: string;
  mimeType: string;
  createdAt: string;
}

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
}: FileDetailClientProps) {
  const router = useRouter();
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

  const FileIconComponent = getFileIcon(file.mimeType);
  const isMutateDisabled = file.isReadOnly && user.role !== "SUPERADMIN";
  // Manage rights come from the server-resolved level (owner, grant, or
  // moderating admin); a read-only lock still blocks non-admins.
  const isManager = permissionLevel === "ADMIN" || permissionLevel === "SUPERADMIN";
  const userCanManage = isManager && (!file.isReadOnly || isAdminOrAbove(user.role));
  // Editors may upload new versions / restore history but not manage the file.
  const userCanEdit =
    (isManager || permissionLevel === "EDITOR") &&
    (!file.isReadOnly || isAdminOrAbove(user.role));
  const isSoftDeleted = !!file.deletedAt;

  // Check if previewable
  const isImage = file.mimeType.startsWith("image/");
  const isVideo = file.mimeType.startsWith("video/");
  const isAudio = file.mimeType.startsWith("audio/");
  const isPdf = file.mimeType === "application/pdf";
  const isText =
    file.mimeType.startsWith("text/") ||
    file.mimeType === "application/json" ||
    file.mimeType === "application/javascript";
  const isPreviewable = isImage || isVideo || isAudio || isPdf || isText;

  // Stable streaming endpoint for media — honors Range requests for seeking.
  const fileSrc = `/api/files/${file.id}`;

  // Note history view restricted to owner and admin/superadmin
  const canViewNoteHistory =
    permissionLevel === "SUPERADMIN" ||
    permissionLevel === "ADMIN" ||
    file.ownerId === user.id;

  const handleRefresh = () => {
    router.refresh();
  };

  const handleDelete = () => {
    startTransition(async () => {
      try {
        unwrap(await softDeleteFile({ fileId: file.id }));
        toast.success("File moved to recycle bin");
        setIsDeleteOpen(false);
        router.push("/files");
      } catch (err: any) {
        toast.error(err?.message || "Failed to delete file");
      }
    });
  };

  const handleRecover = () => {
    startTransition(async () => {
      try {
        unwrap(await recoverFile({ fileId: file.id }));
        toast.success("File recovered successfully");
        router.refresh();
      } catch (err: any) {
        toast.error(err?.message || "Failed to recover file");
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
    } catch (err: any) {
      toast.error(err.message || "Failed to start compression", {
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
    } catch (err: any) {
      toast.error(err.message || "Failed to promote file", { id: toastId });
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
    const expiry = new Date(file.expiresAt);
    const diff = expiry.getTime() - Date.now();
    if (diff <= 0) return "Expired";
    return `Expires: ${expiry.toLocaleDateString()}`;
  };

  const expiresText = getExpiresText();

  return (
    <div className="flex w-full min-w-0 flex-1 flex-col gap-5 sm:gap-6">
      {/* Soft deleted warning banner */}
      {isSoftDeleted && (
        <div role="status" className="flex flex-col items-start justify-between gap-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4 text-zinc-600 sm:flex-row sm:items-center sm:gap-4 dark:border-zinc-800 dark:bg-zinc-900/40 dark:text-zinc-400">
          <div className="flex items-start gap-3">
            <AlertTriangle className="size-5 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-sm">
                This file is in the Recycle Bin
              </p>
              <p className="text-xs text-zinc-500 dark:text-zinc-500 mt-0.5">
                Deleted on {new Date(file.deletedAt!).toLocaleDateString()}{" "}
                (Grace period: 30 days before permanent wipe).
              </p>
            </div>
          </div>
          {user.role === "SUPERADMIN" && (
            <Button
              variant="outline"
              size="sm"
              className="border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-800 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              onClick={handleRecover}
              disabled={isPending}
            >
              <CornerUpLeft className="size-4 mr-2" /> Recover File
            </Button>
          )}
        </div>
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
      <div className="flex flex-col gap-4 border-b pb-5 sm:pb-6 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-3">
          <div className="flex items-start gap-3">
            <div className="hidden shrink-0 rounded-xl border bg-muted/80 p-2.5 text-muted-foreground sm:block">
              <FileIconComponent className="size-6 shrink-0" />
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
            {file.visibility === "PUBLIC" ? (
              <Badge
                variant="secondary"
                className="bg-zinc-100 text-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300 border-none"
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
                className="bg-zinc-100 text-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300 border-none"
              >
                <KeyRound className="size-3 mr-1" /> Password
              </Badge>
            )}
            {file.isReadOnly && (
              <Badge
                variant="outline"
                className="border-zinc-300 text-zinc-700 bg-zinc-50 dark:border-zinc-700 dark:text-zinc-300 dark:bg-zinc-900/50"
              >
                Read-only
              </Badge>
            )}
            {file.isMentionRestricted && (
              <Badge
                variant="secondary"
                className="bg-zinc-100 text-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300 border-none"
              >
                Gated
              </Badge>
            )}
            {expiresText && (
              <Badge
                variant="secondary"
                className="bg-zinc-100 text-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300 border-none"
              >
                <Calendar className="size-3 mr-1" /> {expiresText}
              </Badge>
            )}
          </div>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:justify-end">
          {!isSoftDeleted && (
            <StarButton
              fileId={file.id}
              initialStarred={initialStarred}
              className="size-10 border"
            />
          )}

          {/* Download button - always shown */}
          <Button asChild className="shadow-xs">
            <a href={`/api/files/${file.id}?download=1`} download={file.displayName}>
              <Download className="size-4 mr-2" /> Download
            </a>
          </Button>

          {/* Editors (non-managers) can upload a new version */}
          {userCanEdit && !userCanManage && !isSoftDeleted && (
            <Button variant="outline" onClick={() => setIsReplaceOpen(true)}>
              <FileUp className="size-4 mr-2" /> New version
            </Button>
          )}

          {/* Config Lifecycle settings button */}
          {userCanManage && !isSoftDeleted && (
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
          {userCanManage && !isSoftDeleted && (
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
                    <RefreshCw className="size-4 mr-2" /> Replace Binary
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
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-4">
        {/* Left Side: Tabs area (Overview / Notes / Sharing) */}
        <div className="min-w-0 space-y-6 lg:col-span-3">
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
                <CardHeader className="py-4 border-b">
                  <CardTitle className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">
                    File Preview
                  </CardTitle>
                </CardHeader>
                <CardContent className="flex min-h-48 flex-col justify-center p-3 sm:min-h-[300px] sm:p-4">
                  {isSoftDeleted ? (
                    <div className="flex flex-col items-center justify-center text-center p-6 text-muted-foreground">
                      <AlertTriangle className="size-10 text-zinc-400 mb-2" />
                      <p className="text-sm font-medium">Preview Unavailable</p>
                      <p className="text-xs mt-1">
                        This file is currently in the recycle bin.
                      </p>
                    </div>
                  ) : isPreviewable ? (
                    <div className="w-full flex justify-center">
                      {isImage && (
                        <ImageViewer src={fileSrc} alt={file.displayName} />
                      )}
                      {isVideo && (
                        <VideoPlayer src={fileSrc} alt={file.displayName} />
                      )}
                      {isAudio && (
                        <AudioPlayer src={fileSrc} alt={file.displayName} />
                      )}
                      {isPdf && (
                        <iframe
                          src={`${fileSrc}#toolbar=0`}
                          className="h-[70dvh] min-h-80 w-full rounded-lg border shadow-xs sm:h-[600px]"
                          title="PDF Preview"
                        />
                      )}
                      {isText && <TextFilePreview fileId={file.id} />}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center text-center p-8 text-muted-foreground">
                      <FileIconComponent className="size-16 text-muted-foreground/30 mb-3" />
                      <p className="text-sm font-medium">
                        No Preview Available
                      </p>
                      <p className="text-xs mt-1">
                        Downloading this file is recommended for viewing.
                      </p>
                    </div>
                  )}
                </CardContent>
              </Card>

              {/* Metadata Info Grid */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 xl:grid-cols-3">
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
                        className="bg-zinc-100 text-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300"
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
                    <FileIntegrity fileId={file.id} version={file.version ?? 1} />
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
                      <div className="space-y-2.5">
                        {derivatives.map((d) => {
                          const originalSize = BigInt(file.size);
                          const compressedSize = BigInt(d.size);
                          const ratio =
                            originalSize > 0
                              ? (
                                  (1 -
                                    Number(compressedSize) /
                                      Number(originalSize)) *
                                  100
                                ).toFixed(0)
                              : "0";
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
                                  <span className="font-semibold text-zinc-700 dark:text-zinc-300">
                                    Saved {ratio}%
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
                    </div>
                  )}

                  {!parentFile && file.mimeType !== "application/gzip" && (
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pt-2">
                      <div className="space-y-0.5">
                        <p className="text-xs font-semibold text-muted-foreground uppercase">
                          Non-Destructive Gzip Compression
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Compress this file server-side to save storage space.
                          The original file remains intact.
                        </p>
                      </div>
                      <Button
                        onClick={handleCompress}
                        disabled={
                          isCompressing ||
                          isPromoting !== null ||
                          isMutateDisabled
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
                    </div>
                  )}
                  {file.mimeType === "application/gzip" && !parentFile && (
                    <p className="text-xs text-muted-foreground italic bg-muted/20 p-3 rounded-lg">
                      This is a compressed gzip file.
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
        <div className="min-w-0 space-y-6 lg:col-span-1 lg:mt-14">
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
                canEdit={userCanEdit}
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
      {userCanManage && !isSoftDeleted && (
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
                  className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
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
