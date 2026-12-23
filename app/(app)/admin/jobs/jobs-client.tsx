"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import {
  Activity,
  Briefcase,
  AlertOctagon,
  Clock,
  CheckCircle,
  XCircle,
  Eye,
  AlertTriangle,
  Layers,
  Search,
  RotateCcw,
} from "lucide-react";
import { toast } from "sonner";
import { retryDeadJob } from "@/actions/jobs";
import { unwrap } from "@/lib/result";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatRelativeDate } from "@/lib/format";
import { LoadMore } from "@/components/load-more";
import { uniqueById, useInfiniteList, type PageResult } from "@/hooks/use-infinite-list";
import { JOB_TABS, JOBS_PAGE_SIZE, type JobTab } from "./job-tabs";
import { JobType, JobStatus } from "@prisma/client";

interface JobItem {
  id: string;
  type: JobType;
  status: JobStatus;
  payload: unknown;
  attempts: number;
  maxAttempts: number;
  result: object | null;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One page of the console, newest first. */
export interface JobPage {
  jobs: JobItem[];
  nextCursor: string | null;
}

interface JobsClientProps {
  /** First page of every tab. */
  pages: Record<JobTab, JobPage>;
  queueDepth: number;
  cacheHitRate: number;
}

function parseJobsPage(json: unknown): PageResult<JobItem> {
  const data = (json ?? {}) as { jobs?: JobItem[]; nextCursor?: string | null };
  return { items: data.jobs ?? [], nextCursor: data.nextCursor ?? null };
}

function getStatusBadge(status: JobStatus) {
  switch (status) {
    case "PENDING":
      return (
        <Badge
          variant="outline"
          className="gap-1 py-0.5 text-[11px] font-medium"
        >
          <Clock className="size-3 text-muted-foreground" /> Pending
        </Badge>
      );
    case "RUNNING":
      return (
        <Badge
          variant="outline"
          className="gap-1 py-0.5 text-[11px] font-medium animate-pulse bg-muted text-foreground"
        >
          <Activity className="size-3" /> Running
        </Badge>
      );
    case "COMPLETED":
      return (
        <Badge
          variant="outline"
          className="gap-1 py-0.5 text-[11px] font-medium bg-muted/50 border-border text-foreground"
        >
          <CheckCircle className="size-3" /> Completed
        </Badge>
      );
    case "FAILED":
      return (
        <Badge
          variant="outline"
          className="gap-1 py-0.5 text-[11px] font-medium border-border text-foreground"
        >
          <XCircle className="size-3" /> Failed
        </Badge>
      );
    case "DEAD_LETTER":
      return (
        <Badge
          variant="outline"
          className="gap-1 py-0.5 text-[11px] font-medium border-foreground/30 text-foreground bg-muted"
        >
          <AlertOctagon className="size-3" /> DLQ (Dead)
        </Badge>
      );
    default:
      return null;
  }
}

interface JobsTableProps {
  tab: JobTab;
  /** Server-rendered first page of the tab. */
  page: JobPage;
  searchTerm: string;
  withRetry: (job: JobItem) => JobItem;
  retryingId: string | null;
  onRetry: (job: JobItem) => void;
  onInspect: (job: JobItem) => void;
}

/**
 * Jobs of one status tab; older ones load on scroll. Remount it (`key`) per tab. The text
 * search only covers loaded rows and turns auto-loading off: finished jobs are never purged,
 * so a rare term would otherwise page through the whole history.
 */
function JobsTable({
  tab,
  page,
  searchTerm,
  withRetry,
  retryingId,
  onRetry,
  onInspect,
}: JobsTableProps) {
  const status = JOB_TABS[tab];
  const more = useInfiniteList<JobItem>({
    url: `/api/v1/admin/jobs?limit=${JOBS_PAGE_SIZE}${status ? `&status=${status}` : ""}`,
    initialCursor: page.nextCursor,
    resetToken: page,
    parse: parseJobsPage,
  });
  const loaded = uniqueById([...page.jobs, ...more.items]);
  const term = searchTerm.trim().toLowerCase();
  const filteredJobs = loaded.map(withRetry).filter(
    (j) =>
      (!status || j.status === status) &&
      (j.id.toLowerCase().includes(term) ||
        j.type.toLowerCase().includes(term) ||
        j.error?.toLowerCase().includes(term)),
  );

  return (
    <ScrollArea className="max-h-[min(36rem,65dvh)]">
    <Table className="table-fixed">
      <TableHeader>
        <TableRow>
          <TableHead className="hidden w-32 md:table-cell">Job ID</TableHead>
          <TableHead>Job type</TableHead>
          <TableHead className="hidden w-36 sm:table-cell">Status</TableHead>
          <TableHead className="hidden w-24 @3xl/main:table-cell">Attempts</TableHead>
          <TableHead className="hidden w-64 @5xl/main:table-cell">
            Error
          </TableHead>
          <TableHead className="hidden w-28 sm:table-cell">Created</TableHead>
          <TableHead className="w-24 text-right">
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {filteredJobs.length === 0 ? (
          <TableRow>
            <TableCell
              colSpan={7}
              className="h-32 pt-8 text-center text-muted-foreground"
            >
              <div className="flex flex-col items-center justify-center space-y-1">
                <Briefcase className="size-8 text-muted-foreground/30 stroke-[1.5]" />
                <span className="text-sm font-medium">
                  No background jobs found
                </span>
                <span className="text-xs text-muted-foreground/80">
                  No jobs match the current filter.
                </span>
              </div>
            </TableCell>
          </TableRow>
        ) : (
          filteredJobs.map((job) => (
            <TableRow key={job.id}>
              <TableCell className="hidden truncate font-mono text-xs font-semibold text-muted-foreground md:table-cell">
                {job.id.slice(0, 12)}…
              </TableCell>
              <TableCell className="text-sm font-semibold">
                <span className="block truncate">{job.type}</span>
                <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-normal text-muted-foreground sm:hidden">
                  {getStatusBadge(job.status)}
                  {formatRelativeDate(job.createdAt)}
                </span>
              </TableCell>
              <TableCell className="hidden sm:table-cell">{getStatusBadge(job.status)}</TableCell>
              <TableCell className="hidden text-sm @3xl/main:table-cell">
                <span
                  className={
                    job.attempts >= job.maxAttempts
                      ? "text-foreground font-bold"
                      : "text-muted-foreground"
                  }
                >
                  {job.attempts}
                </span>{" "}
                / {job.maxAttempts}
              </TableCell>
              <TableCell className="hidden truncate font-mono text-xs text-muted-foreground @5xl/main:table-cell">
                {job.error || (
                  <span className="text-muted-foreground/50 italic font-sans">
                    —
                  </span>
                )}
              </TableCell>
              <TableCell className="hidden text-xs text-muted-foreground sm:table-cell">
                {formatRelativeDate(job.createdAt)}
              </TableCell>
              <TableCell className="text-right whitespace-nowrap">
                {(job.status === "DEAD_LETTER" || job.status === "FAILED") && (
                  <Button
                    variant="ghost"
                    size="icon"
                    disabled={retryingId === job.id}
                    onClick={() => onRetry(job)}
                    className="size-10 cursor-pointer text-muted-foreground hover:bg-muted hover:text-foreground md:size-8"
                  >
                    <RotateCcw className="size-4" />
                    <span className="sr-only">Retry job</span>
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => onInspect(job)}
                  className="size-10 cursor-pointer text-muted-foreground hover:bg-muted hover:text-foreground md:size-8"
                >
                  <Eye className="size-4" />
                  <span className="sr-only">Inspect job</span>
                </Button>
              </TableCell>
            </TableRow>
          ))
        )}
      </TableBody>
    </Table>
    {more.hasMore && (
      <LoadMore
        hasMore
        status={more.status}
        error={more.error}
        onLoadMore={more.loadMore}
        loadedCount={loaded.length}
        noun="jobs"
        auto={!term}
      />
    )}
    </ScrollArea>
  );
}

export function JobsClient({ pages, queueDepth, cacheHitRate }: JobsClientProps) {
  const router = useRouter();
  /** Retried job id → its `updatedAt` then: shown as pending until the server row changes. */
  const [retried, setRetried] = useState<Map<string, string>>(() => new Map());
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState("");
  const [selectedJob, setSelectedJob] = useState<JobItem | null>(null);
  const [activeTab, setActiveTab] = useState<JobTab>("all");

  const withRetry = (job: JobItem): JobItem =>
    retried.get(job.id) === job.updatedAt
      ? { ...job, status: "PENDING", attempts: 0, error: null }
      : job;

  const handleRetry = async (job: JobItem) => {
    setRetryingId(job.id);
    try {
      unwrap(await retryDeadJob({ jobId: job.id }));
      setRetried((prev) => new Map(prev).set(job.id, job.updatedAt));
      toast.success("Job re-queued");
      router.refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to retry job");
    } finally {
      setRetryingId(null);
    }
  };

  /** Jobs in a tab's first page; "50+" when there are more. */
  const countOf = (tab: JobTab) => {
    const { jobs, nextCursor } = pages[tab];
    const count = jobs.filter((j) => withRetry(j).status === JOB_TABS[tab]).length;
    return { count, label: `${count}${nextCursor ? "+" : ""}` };
  };
  const dlq = countOf("dlq");
  const running = countOf("running");
  const failed = countOf("failed");

  return (
    <div className="space-y-6">
      {/* Metrics Section */}
      <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 @3xl/main:grid-cols-3">
        <Card className="border border-border/80 shadow-sm">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">
              System Telemetry
            </CardTitle>
            <Layers className="size-4 text-primary" />
          </CardHeader>
          <CardContent>
            <div className="text-lg font-bold space-y-1">
              <div>
                Queue Depth:{" "}
                <span className="font-mono text-primary">{queueDepth}</span>{" "}
                jobs
              </div>
              <div className="text-sm text-muted-foreground font-normal">
                Cache Hit Rate:{" "}
                <span className="font-mono font-semibold text-foreground">
                  {cacheHitRate.toFixed(1)}%
                </span>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="border border-border/80 shadow-sm">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">
              Active Workers
            </CardTitle>
            <Activity className="size-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-xl font-bold">{running.label} Running</div>
            <p className="text-xs text-muted-foreground mt-1">
              Active background execution threads
            </p>
          </CardContent>
        </Card>

        <Card className="border border-border/80 shadow-sm">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">
              Dead Letter Queue
            </CardTitle>
            <AlertTriangle
              className={
                dlq.count > 0
                  ? "size-4 text-foreground animate-pulse"
                  : "size-4 text-muted-foreground/60"
              }
            />
          </CardHeader>
          <CardContent>
            <div className="text-xl font-bold text-foreground">
              {dlq.label} Failures
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              Jobs requiring superadmin intervention
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Filter and Table */}
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
          <div className="flex items-center relative w-full sm:max-w-sm">
            <Search className="absolute left-3 size-4 text-muted-foreground" />
            <Input
              placeholder="Search by ID, type or error…"
              aria-label="Search jobs"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="pl-9 border-0"
            />
          </div>
        </div>

        <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
          <Tabs
            defaultValue="all"
            value={activeTab}
            onValueChange={(tab) => setActiveTab(tab as JobTab)}
            className="w-full"
          >
            <CardHeader className="border-b border-border/50 px-3 py-3 sm:px-6">
              <TabsList className="flex h-10 w-full max-w-full justify-start overflow-x-auto sm:w-fit">
                <TabsTrigger value="all" className="flex-none px-3 text-xs">
                  All
                </TabsTrigger>
                <TabsTrigger value="pending" className="flex-none px-3 text-xs">
                  Pending
                </TabsTrigger>
                <TabsTrigger value="running" className="flex-none px-3 text-xs">
                  Running
                  {running.count > 0 && (
                    <span className="ml-1 size-1.5 rounded-full bg-foreground animate-pulse" />
                  )}
                </TabsTrigger>
                <TabsTrigger value="completed" className="flex-none px-3 text-xs">
                  Completed
                </TabsTrigger>
                <TabsTrigger value="failed" className="flex-none px-3 text-xs">
                  Failed
                  {failed.count > 0 && (
                    <Badge
                      variant="outline"
                      className="ml-1 h-4 px-1 text-[11px] border-foreground/30 text-foreground font-bold bg-muted/50"
                    >
                      {failed.label}
                    </Badge>
                  )}
                </TabsTrigger>
                <TabsTrigger value="dlq" className="flex-none px-3 text-xs">
                  DLQ
                  {dlq.count > 0 && (
                    <Badge
                      variant="outline"
                      className="ml-1 h-4 px-1 text-[11px] border-foreground/30 text-foreground font-bold bg-muted/50"
                    >
                      {dlq.label}
                    </Badge>
                  )}
                </TabsTrigger>
              </TabsList>
            </CardHeader>
            <CardContent className="p-0">
              <JobsTable
                key={activeTab}
                tab={activeTab}
                page={pages[activeTab]}
                searchTerm={searchTerm}
                withRetry={withRetry}
                retryingId={retryingId}
                onRetry={handleRetry}
                onInspect={setSelectedJob}
              />
            </CardContent>
          </Tabs>
        </Card>
      </div>

      {/* Drawer for Inspecting Job details */}
      <Sheet
        open={selectedJob !== null}
        onOpenChange={(open) => !open && setSelectedJob(null)}
      >
        {selectedJob && (
          <SheetContent className="w-full overflow-y-auto sm:max-w-xl">
            <SheetHeader className="space-y-1.5 border-b border-border/80 px-4 pt-6 pb-4 sm:px-8 sm:pt-8">
              <SheetTitle className="flex items-center gap-2 pr-8 text-lg font-semibold">
                <Briefcase className="size-5 text-primary" /> Inspect Job
                Details
              </SheetTitle>
              <SheetDescription className="font-mono text-xs break-all">
                ID: {selectedJob.id}
              </SheetDescription>
            </SheetHeader>

            <div className="space-y-5 px-4 py-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-8">
              {/* Status and Type Grid */}
              <div className="grid grid-cols-1 gap-4 min-[400px]:grid-cols-2">
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Job Type
                  </span>
                  <p className="text-sm font-semibold">{selectedJob.type}</p>
                </div>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Status
                  </span>
                  <div>{getStatusBadge(selectedJob.status)}</div>
                </div>
              </div>

              {/* Attempts and Timestamps */}
              <div className="grid grid-cols-1 gap-4 min-[400px]:grid-cols-2">
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Attempts
                  </span>
                  <p className="text-sm">
                    <strong>{selectedJob.attempts}</strong> of{" "}
                    <strong>{selectedJob.maxAttempts}</strong> maximum
                  </p>
                </div>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Created At
                  </span>
                  <p className="text-xs text-muted-foreground">
                    {new Date(selectedJob.createdAt).toLocaleString()}
                  </p>
                </div>
              </div>

              {/* Lifecycle Timings */}
              <div className="grid grid-cols-1 gap-4 min-[400px]:grid-cols-2">
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Started At
                  </span>
                  <p className="text-xs text-muted-foreground">
                    {selectedJob.startedAt
                      ? new Date(selectedJob.startedAt).toLocaleString()
                      : "—"}
                  </p>
                </div>
                <div className="space-y-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    Completed At
                  </span>
                  <p className="text-xs text-muted-foreground">
                    {selectedJob.completedAt
                      ? new Date(selectedJob.completedAt).toLocaleString()
                      : "—"}
                  </p>
                </div>
              </div>

              {/* Error Trace if any */}
              {selectedJob.error && (
                <div className="space-y-1.5 p-3 rounded bg-muted/50 border border-border text-muted-foreground">
                  <span className="flex items-center gap-1.5 text-xs font-medium">
                    <XCircle className="size-3.5" /> Error Log
                  </span>
                  <p className="text-xs font-mono whitespace-pre-wrap leading-relaxed">
                    {selectedJob.error}
                  </p>
                </div>
              )}

              {/* JSON Payload */}
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">
                  Payload JSON
                </span>
                <div className="max-h-[40dvh] overflow-auto rounded border border-border/60 bg-muted/60 p-3 sm:p-4">
                  <pre className="text-xs font-mono text-foreground leading-normal">
                    {JSON.stringify(selectedJob.payload, null, 2)}
                  </pre>
                </div>
              </div>

              {/* JSON Result */}
              {selectedJob.result && (
                <div className="space-y-1.5">
                  <span className="text-xs font-medium text-muted-foreground">
                    Result JSON
                  </span>
                  <div className="max-h-[40dvh] overflow-auto rounded border border-border/60 bg-muted/60 p-3 sm:p-4">
                    <pre className="text-xs font-mono text-foreground leading-normal">
                      {JSON.stringify(selectedJob.result, null, 2)}
                    </pre>
                  </div>
                </div>
              )}
            </div>
          </SheetContent>
        )}
      </Sheet>
    </div>
  );
}
