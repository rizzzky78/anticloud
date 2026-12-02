"use client";

import { useJobs } from "@/components/jobs-context";
import {
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  DrawerDescription,
  DrawerClose,
} from "@/components/ui/drawer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Briefcase,
  Clock,
  Activity,
  CheckCircle,
  XCircle,
  AlertOctagon,
  Download,
  Eye,
  Trash2,
  AlertTriangle,
  X,
  Loader2,
} from "lucide-react";
import { formatRelativeDate } from "@/lib/format";
import Link from "next/link";

export function JobsDrawer() {
  const { jobs, isDrawerOpen, setDrawerOpen, clearJobs } = useJobs();

  const getStatusBadge = (status: string) => {
    switch (status) {
      case "PENDING":
        return (
          <Badge variant="outline" className="gap-1 text-[10px] uppercase font-bold tracking-wider py-0.5">
            <Clock className="size-3 text-muted-foreground" /> Pending
          </Badge>
        );
      case "RUNNING":
        return (
          <Badge variant="outline" className="gap-1 text-[10px] uppercase font-bold tracking-wider py-0.5 animate-pulse bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
            <Activity className="size-3" /> Running
          </Badge>
        );
      case "COMPLETED":
        return (
          <Badge variant="outline" className="gap-1 text-[10px] uppercase font-bold tracking-wider py-0.5 bg-zinc-50 border-zinc-200 text-zinc-700 dark:bg-zinc-900/50 dark:border-zinc-800 dark:text-zinc-300">
            <CheckCircle className="size-3" /> Completed
          </Badge>
        );
      case "FAILED":
        return (
          <Badge variant="outline" className="gap-1 text-[10px] uppercase font-bold tracking-wider py-0.5 border-zinc-300 text-zinc-700 dark:border-zinc-700 dark:text-zinc-400">
            <XCircle className="size-3" /> Failed
          </Badge>
        );
      case "DEAD_LETTER":
        return (
          <Badge variant="outline" className="gap-1 text-[10px] uppercase font-bold tracking-wider py-0.5 border-zinc-400 text-zinc-800 bg-zinc-100 dark:border-zinc-600 dark:text-zinc-200 dark:bg-zinc-900">
            <AlertOctagon className="size-3" /> DLQ
          </Badge>
        );
      default:
        return null;
    }
  };

  const getJobTitle = (type: string) => {
    switch (type) {
      case "BULK_ARCHIVE":
        return "Bulk Download Archive";
      case "COMPRESSION":
        return "File Compression";
      case "TTL_EXPIRY":
        return "TTL Expiry Cleanup";
      default:
        return type;
    }
  };

  return (
    <Drawer open={isDrawerOpen} onOpenChange={setDrawerOpen} direction="right">
      <DrawerContent className="ml-auto h-full w-full max-w-full border-l bg-background sm:max-w-md">
        <div className="flex flex-col h-full">
          <DrawerHeader className="flex flex-row items-start justify-between gap-2 border-b px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-4 sm:px-6">
            <div className="min-w-0 space-y-0.5 text-left">
              <DrawerTitle className="flex items-center gap-2 text-base font-semibold">
                <Briefcase className="size-4 text-primary" /> Task Console
              </DrawerTitle>
              <DrawerDescription className="text-xs">
                Monitor and access recent background operations.
              </DrawerDescription>
            </div>
            <div className="-mr-2 flex shrink-0 items-center gap-1">
              {jobs.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={clearJobs}
                  className="h-10 gap-1.5 px-2.5 text-xs text-muted-foreground hover:text-destructive md:h-8"
                >
                  <Trash2 className="size-3.5" /> Clear
                </Button>
              )}
              <DrawerClose asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-10 text-muted-foreground md:size-8"
                  aria-label="Close tasks console"
                >
                  <X className="size-4" />
                </Button>
              </DrawerClose>
            </div>
          </DrawerHeader>

          <div className="flex-1 space-y-3 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:space-y-4 sm:p-6">
            {jobs.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-48 text-center text-muted-foreground space-y-2">
                <Briefcase className="size-8 text-muted-foreground/30 stroke-[1.5]" />
                <p className="text-sm font-medium">No tasks found</p>
                <p className="text-xs text-muted-foreground/70">
                  Operations like bulk downloads or compression will show up here.
                </p>
              </div>
            ) : (
              jobs.map((job) => (
                <div key={job.id} className="p-4 rounded-lg border bg-card/50 shadow-xs space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <h4 className="text-sm font-semibold text-foreground">
                        {getJobTitle(job.type)}
                      </h4>
                      <p className="font-mono text-xs text-muted-foreground">
                        ID: {job.id.slice(0, 8)}…
                      </p>
                    </div>
                    <div>{getStatusBadge(job.status)}</div>
                  </div>

                  {/* Progress Indicator for pending/running jobs */}
                  {(job.status === "PENDING" || job.status === "RUNNING") && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
                      <Loader2 className="size-3.5 animate-spin" />
                      {job.status === "PENDING" ? "Waiting in queue…" : "Processing…"}
                    </p>
                  )}

                  {/* Completed results action */}
                  {job.status === "COMPLETED" && (
                    <div className="flex items-center gap-2">
                      {job.type === "BULK_ARCHIVE" && job.result?.downloadUrl && (
                        <Button asChild size="sm" className="h-10 w-full gap-1.5 text-xs shadow-xs md:h-8">
                          <a href={job.result.downloadUrl}>
                            <Download className="size-3.5" /> Download ZIP
                          </a>
                        </Button>
                      )}
                      {job.type === "COMPRESSION" && job.result?.derivedFileId && (
                        <Button asChild variant="outline" size="sm" className="h-10 w-full gap-1.5 text-xs md:h-8" onClick={() => setDrawerOpen(false)}>
                          <Link href={`/files/${job.result.derivedFileId}`}>
                            <Eye className="size-3.5" /> View Compressed File
                          </Link>
                        </Button>
                      )}
                    </div>
                  )}

                  {/* Failed log details */}
                  {(job.status === "FAILED" || job.status === "DEAD_LETTER") && job.error && (
                    <div className="flex items-start gap-1.5 p-2 rounded bg-zinc-50 border border-zinc-200 text-zinc-600 dark:bg-zinc-900/40 dark:border-zinc-800 dark:text-zinc-400 text-xs font-mono">
                      <AlertTriangle className="size-3.5 shrink-0 mt-0.5" />
                      <p className="line-clamp-2 leading-relaxed" title={job.error}>
                        {job.error}
                      </p>
                    </div>
                  )}

                  <div className="text-right text-xs text-muted-foreground">
                    Created {formatRelativeDate(job.createdAt)}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
