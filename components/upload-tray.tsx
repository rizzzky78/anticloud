"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type { ScanPhase } from "@/lib/api/types";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { ScrollArea } from "@/components/ui/scroll-area";
import { MimeIcon } from "@/components/file-list-types";
import { formatBytes } from "@/lib/format";
import {
  useUploads,
  hydrateUploads,
  cancelUpload,
  cancelAllUploads,
  clearInactiveUploads,
  dismissUpload,
  retryUpload,
  type UploadTask,
} from "@/lib/upload-queue";

/**
 * Floating panel for background uploads: per-file progress, cancel, retry,
 * and recovery of uploads a page reload interrupted. Mounted once in the
 * app shell, so it stays visible while the user keeps working.
 */
export function UploadTray({ userId }: { userId: string }) {
  const router = useRouter();
  const tasks = useUploads((s) => s.tasks);
  const completed = useUploads((s) => s.completed);
  const [collapsed, setCollapsed] = useState(false);
  const resumeInputRef = useRef<HTMLInputElement>(null);
  const resumeIdRef = useRef<string | null>(null);
  const refreshedAtRef = useRef(completed);

  useEffect(() => {
    hydrateUploads(userId);
  }, [userId]);

  const active = tasks.filter((t) => t.status === "queued" || t.status === "uploading").length;
  const blocked = tasks.filter((t) => t.status === "success" && t.scanStatus === "INFECTED").length;
  const done = tasks.filter((t) => t.status === "success").length - blocked;
  const failed = tasks.filter((t) => t.status === "error").length;
  const interrupted = tasks.filter((t) => t.status === "interrupted").length;

  // Refresh listings once the queue drains, not after every single file.
  useEffect(() => {
    if (active === 0 && completed !== refreshedAtRef.current) {
      refreshedAtRef.current = completed;
      router.refresh();
    }
  }, [active, completed, router]);

  if (tasks.length === 0) return null;

  const title =
    active > 0
      ? `Uploading ${active} file${active === 1 ? "" : "s"}`
      : interrupted > 0
        ? `${interrupted} upload${interrupted === 1 ? "" : "s"} interrupted`
        : failed > 0
          ? `${failed} upload${failed === 1 ? "" : "s"} failed`
          : [
              done > 0 && `${done} upload${done === 1 ? "" : "s"} complete`,
              blocked > 0 && `${blocked} file${blocked === 1 ? "" : "s"} blocked`,
            ]
              .filter(Boolean)
              .join(", ");

  const close = () => {
    if (active > 0) {
      if (!confirm(`Cancel ${active} upload${active === 1 ? "" : "s"} in progress?`)) return;
      cancelAllUploads();
    }
    clearInactiveUploads();
  };

  const chooseFileFor = (id: string) => {
    resumeIdRef.current = id;
    resumeInputRef.current?.click();
  };

  const retry = (id: string, file?: File) => {
    const err = retryUpload(id, file);
    if (err) toast.error(err);
  };

  return (
    <section
      aria-label="Uploads"
      className="fixed right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 w-[min(24rem,calc(100vw-2rem))] overflow-hidden rounded-xl border bg-card text-card-foreground shadow-lg"
    >
      <header className="flex items-center gap-2 border-b bg-muted/40 py-1.5 pr-1.5 pl-4">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" aria-live="polite">
          {title}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          className="size-9 md:size-8"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? "Expand uploads" : "Collapse uploads"}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-9 md:size-8"
          onClick={close}
          aria-label={active > 0 ? "Cancel all uploads and close" : "Close uploads"}
        >
          <X className="size-4" />
        </Button>
      </header>

      {!collapsed && (
        <ScrollArea className="max-h-[min(18rem,50dvh)]">
          <ul className="divide-y">
            {tasks.map((task) => (
              <UploadRow
                key={task.id}
                task={task}
                onCancel={() => cancelUpload(task.id)}
                onDismiss={() => dismissUpload(task.id)}
                onRetry={() => retry(task.id)}
                onChooseFile={() => chooseFileFor(task.id)}
              />
            ))}
          </ul>
        </ScrollArea>
      )}

      <input
        ref={resumeInputRef}
        type="file"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const id = resumeIdRef.current;
          e.target.value = "";
          resumeIdRef.current = null;
          if (file && id) retry(id, file);
        }}
      />
    </section>
  );
}

const SCAN_PHASE_TEXT: Record<ScanPhase, string> = {
  queued: "waiting for virus scan",
  scanning: "scanning for viruses",
  retrying: "scanner unavailable, retrying the scan",
};

/** Outcome line of a finished upload, following its antivirus scan live. */
function UploadedStatus({ task }: { task: UploadTask }) {
  const line = "flex items-center gap-1 text-xs text-muted-foreground";
  const saved = task.replaceFileId ? "Saved as a new version" : "Uploaded";
  const savedTo = task.replaceFileId ? `${saved} in ${task.folderPath}` : `${saved} to ${task.folderPath}`;
  switch (task.scanStatus) {
    case "PENDING":
      return (
        <p className={line} role="status">
          <Loader2 className="size-3.5 shrink-0 animate-spin" />{" "}
          {saved} · {SCAN_PHASE_TEXT[task.scanPhase ?? "queued"]}
        </p>
      );
    case "INFECTED":
      return (
        <p className="flex items-center gap-1 text-xs text-destructive" role="status">
          <ShieldAlert className="size-3.5 shrink-0" /> Blocked: a virus was detected
        </p>
      );
    case "FAILED":
      return (
        <p className={line} role="status">
          <AlertCircle className="size-3.5 shrink-0" /> {saved} · virus scan failed, an admin can
          rescan it
        </p>
      );
    case "CLEAN":
      return (
        <p className={line} role="status">
          <ShieldCheck className="size-3.5 shrink-0" /> {savedTo} · no threats found
        </p>
      );
    case "SKIPPED":
      return (
        <p className={line} role="status">
          <CheckCircle2 className="size-3.5 shrink-0" /> {savedTo} · too large to scan
        </p>
      );
    default:
      return (
        <p className={line}>
          <CheckCircle2 className="size-3.5 shrink-0" /> {savedTo}
        </p>
      );
  }
}

function UploadRow({
  task,
  onCancel,
  onDismiss,
  onRetry,
  onChooseFile,
}: {
  task: UploadTask;
  onCancel: () => void;
  onDismiss: () => void;
  onRetry: () => void;
  onChooseFile: () => void;
}) {
  const isActive = task.status === "queued" || task.status === "uploading";

  return (
    <li className="flex items-start gap-3 px-4 py-2.5 text-sm">
      <MimeIcon mimeType={task.type || "application/octet-stream"} className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-baseline justify-between gap-2">
          <span className="min-w-0 truncate font-medium" title={`${task.folderPath}/${task.name}`}>
            {task.name}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {formatBytes(task.size.toString())}
          </span>
        </div>

        {task.status === "uploading" && (
          <div className="flex items-center gap-2">
            <Progress value={task.progress} className="h-1 flex-1" />
            <span className="w-9 text-right text-xs text-muted-foreground tabular-nums">
              {task.progress}%
            </span>
          </div>
        )}
        {task.status !== "success" && (task.replaceFileId || task.sourceName) && (
          <p className="text-xs text-muted-foreground">
            {task.replaceFileId ? "Replaces the existing file" : `From "${task.sourceName}"`}
          </p>
        )}
        {task.status === "queued" && (
          <p className="text-xs text-muted-foreground">{task.error || "Waiting…"}</p>
        )}
        {task.status === "success" && <UploadedStatus task={task} />}
        {task.status === "error" && (
          <p className="flex items-start gap-1 text-xs leading-normal text-destructive">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{task.error || "Upload failed"}</span>
          </p>
        )}
        {task.status === "interrupted" && (
          <div className="space-y-1">
            <p className="flex items-start gap-1 text-xs leading-normal text-muted-foreground">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                Interrupted when the page was closed or reloaded. Nothing was saved.
                {task.hasPassword && " Upload it again from the Upload dialog to set its password."}
              </span>
            </p>
            {!task.hasPassword && (
              <Button variant="outline" size="sm" className="h-8 text-xs" onClick={onChooseFile}>
                Choose file to retry
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="-mt-1 -mr-2 flex shrink-0 items-center">
        {task.status === "error" && (
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            onClick={onRetry}
            aria-label={`Retry ${task.name}`}
          >
            <RotateCw className="size-4" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          onClick={isActive ? onCancel : onDismiss}
          aria-label={isActive ? `Cancel ${task.name}` : `Dismiss ${task.name}`}
        >
          <X className="size-4" />
        </Button>
      </div>
    </li>
  );
}
