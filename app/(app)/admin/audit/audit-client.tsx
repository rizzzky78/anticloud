"use client";

import { useRef, useState, useTransition } from "react";
import {
  FileText,
  Search,
  Filter,
  Calendar,
  Eye,
  Info,
  X,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/responsive-dialog";
import { endOfDay, parseISO, startOfDay } from "date-fns";
import { formatRelativeDate } from "@/lib/format";
import { getAuditLogs, type AuditQueryInput } from "@/actions/audit";
import { errorMessage, unwrap } from "@/lib/result";
import { LoadMore } from "@/components/load-more";
import { uniqueById, type LoadStatus } from "@/hooks/use-infinite-list";
import { toast } from "sonner";

/** Rows per request. */
const PAGE_SIZE = 25;

type AuditFilters = Partial<Omit<AuditQueryInput, "page" | "limit">>;

interface AuditLogItem {
  id: string;
  actorId: string | null;
  actor: {
    id: string;
    name: string;
    email: string;
    username: string | null;
    image: string | null;
  } | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  ip: string | null;
  metadata: unknown;
  createdAt: string;
}

interface AuditClientProps {
  initialLogs: AuditLogItem[];
  initialTotal: number;
  initialTotalPages: number;
  initialActionTypes: string[];
}

export function AuditClient({
  initialLogs,
  initialTotal,
  initialTotalPages,
  initialActionTypes,
}: AuditClientProps) {
  const [logs, setLogs] = useState<AuditLogItem[]>(initialLogs);
  const [total, setTotal] = useState(initialTotal);
  const [totalPages, setTotalPages] = useState(initialTotalPages);
  /** Last page loaded; pages 1 to `page` are on screen. */
  const [page, setPage] = useState(1);
  const [appliedFilters, setAppliedFilters] = useState<AuditFilters>({});
  const [moreStatus, setMoreStatus] = useState<LoadStatus>("idle");
  const [moreError, setMoreError] = useState<string | null>(null);
  /** Bumped by every new search, so a page requested before it is dropped. */
  const searchRun = useRef(0);

  // Filters state
  const [actorQuery, setActorQuery] = useState("");
  const [targetId, setTargetId] = useState("");
  const [action, setAction] = useState("all");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");

  const [selectedLog, setSelectedLog] = useState<AuditLogItem | null>(null);
  const [isPending, startTransition] = useTransition();

  /** Replace the list with the first page of `filters`; later pages load on scroll. */
  const search = (filters: AuditFilters, failure: string, onSuccess?: () => void) => {
    searchRun.current += 1;
    setMoreStatus("idle");
    startTransition(async () => {
      try {
        const result = unwrap(await getAuditLogs({ ...filters, page: 1, limit: PAGE_SIZE }));
        setLogs(result.logs);
        setTotal(result.total);
        setTotalPages(result.totalPages);
        setPage(1);
        setAppliedFilters(filters);
        onSuccess?.();
      } catch (err) {
        toast.error(errorMessage(err, failure));
      }
    });
  };

  const handleSearch = () =>
    search(
      {
        actorQuery: actorQuery.trim() || undefined,
        targetId: targetId.trim() || undefined,
        action: action === "all" ? undefined : action,
        /** Whole days in the viewer's own time zone, sent as exact instants. */
        startDate: startDate ? startOfDay(parseISO(startDate)).toISOString() : undefined,
        endDate: endDate ? endOfDay(parseISO(endDate)).toISOString() : undefined,
      },
      "Failed to search audit logs",
    );

  const handleClearFilters = () => {
    setActorQuery("");
    setTargetId("");
    setAction("all");
    setStartDate("");
    setEndDate("");
    search({}, "Failed to clear filters", () => toast.success("Filters cleared"));
  };

  /** Next page of the applied filters, not of whatever is typed in the form. */
  const loadMore = async () => {
    if (moreStatus === "loading") return;
    const run = searchRun.current;
    setMoreStatus("loading");
    setMoreError(null);
    try {
      const result = unwrap(
        await getAuditLogs({ ...appliedFilters, page: page + 1, limit: PAGE_SIZE }),
      );
      /** A new search replaced the list meanwhile. */
      if (run !== searchRun.current) return;
      setLogs((prev) => uniqueById([...prev, ...result.logs]));
      setTotal(result.total);
      setTotalPages(result.totalPages);
      setPage(page + 1);
      setMoreStatus("idle");
    } catch (err) {
      if (run !== searchRun.current) return;
      setMoreError(errorMessage(err, "Failed to load more logs"));
      setMoreStatus("error");
    }
  };

  const getActionBadge = (actionName: string) => {
    let badgeClass = "border-border bg-muted/50 text-foreground";
    if (actionName.startsWith("file.soft_delete") || actionName.startsWith("file.revoke")) {
      badgeClass = "border-border bg-muted text-foreground";
    }
    return (
      <Badge variant="outline" className={`${badgeClass} text-[10px] font-bold py-0.5 uppercase tracking-wide`}>
        {actionName}
      </Badge>
    );
  };

  return (
    <div className="space-y-6">
      {/* Filtering Surface */}
      <Card className="border border-border/80 bg-card shadow-xs">
        <CardHeader className="pb-3">
          <CardTitle className="text-sm font-semibold flex items-center gap-2">
            <Filter className="size-4 text-primary" /> Filters
          </CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 @5xl/main:grid-cols-5">
            {/* Actor search */}
            <div className="space-y-1.5">
              <label htmlFor="audit-actor" className="text-xs font-medium text-muted-foreground">Actor</label>
              <div className="relative">
                <Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" />
                <Input
                  id="audit-actor"
                  placeholder="Name, email, username…"
                  value={actorQuery}
                  onChange={(e) => setActorQuery(e.target.value)}
                  className="pl-8 h-9 text-sm"
                />
              </div>
            </div>

            {/* Target ID search */}
            <div className="space-y-1.5">
              <label htmlFor="audit-target" className="text-xs font-medium text-muted-foreground">Target ID</label>
              <Input
                id="audit-target"
                placeholder="UUID or object key…"
                value={targetId}
                onChange={(e) => setTargetId(e.target.value)}
                className="h-9 text-sm"
              />
            </div>

            {/* Action Selection */}
            <div className="space-y-1.5">
              <label htmlFor="audit-action" className="text-xs font-medium text-muted-foreground">Action type</label>
              <Select value={action} onValueChange={setAction}>
                <SelectTrigger id="audit-action" className="h-9 w-full text-sm">
                  <SelectValue placeholder="All actions" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All actions</SelectItem>
                  {initialActionTypes.map((t) => (
                    <SelectItem key={t} value={t}>
                      {t}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Start Date */}
            <div className="space-y-1.5">
              <label htmlFor="audit-start" className="text-xs font-medium text-muted-foreground">Start date</label>
              <div className="relative">
                <Input
                  type="date"
                  id="audit-start"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="h-9 text-sm text-muted-foreground font-medium pr-3"
                />
              </div>
            </div>

            {/* End Date */}
            <div className="space-y-1.5">
              <label htmlFor="audit-end" className="text-xs font-medium text-muted-foreground">End date</label>
              <div className="relative">
                <Input
                  type="date"
                  id="audit-end"
                  value={endDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="h-9 text-sm text-muted-foreground font-medium pr-3"
                />
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap justify-end gap-2 border-t border-border/40 pt-3">
            <Button
              variant="outline"
              size="sm"
              onClick={handleClearFilters}
              disabled={isPending}
              className="h-10 cursor-pointer gap-1 text-xs sm:h-8"
            >
              <X className="size-3.5" /> Clear
            </Button>
            <Button
              variant="default"
              size="sm"
              onClick={handleSearch}
              disabled={isPending}
              className="h-10 cursor-pointer gap-1 text-xs sm:h-8"
            >
              <Search className="size-3.5" /> Apply filters
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Results Table */}
      <Card className="overflow-hidden border border-border/80 py-0 shadow-xs">
        <CardContent className="p-0">
          <div className="relative">
            <ScrollArea className="max-h-[min(36rem,65dvh)]">
            <Table className="table-fixed">
              <TableHeader className="bg-muted/30">
                <TableRow>
                  <TableHead className="hidden w-44 md:table-cell">Timestamp</TableHead>
                  <TableHead>Actor</TableHead>
                  <TableHead className="hidden w-44 sm:table-cell">Action</TableHead>
                  <TableHead className="hidden w-52 @3xl/main:table-cell">Target ID</TableHead>
                  <TableHead className="hidden w-36 @5xl/main:table-cell">IP address</TableHead>
                  <TableHead className="w-14 text-right">
                    <span className="sr-only">Inspect</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {isPending ? (
                  Array.from({ length: 5 }).map((_, idx) => (
                    <TableRow key={idx} className="animate-pulse">
                      <TableCell colSpan={6} className="h-12 text-center">
                        <div className="h-4 bg-muted/60 rounded w-5/6 mx-auto" />
                      </TableCell>
                    </TableRow>
                  ))
                ) : logs.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="h-32 text-center">
                      <div className="flex flex-col items-center justify-center space-y-1 text-muted-foreground">
                        <FileText className="size-8 text-muted-foreground/30 stroke-[1.5] mb-1" />
                        <span className="text-sm font-semibold">No audit logs found</span>
                        <span className="text-xs text-muted-foreground/80">
                          Try adjusting your filters or date ranges.
                        </span>
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  logs.map((log) => (
                    <TableRow key={log.id}>
                      <TableCell className="hidden text-xs text-muted-foreground md:table-cell">
                        {new Date(log.createdAt).toLocaleString()}
                        <span className="block text-xs opacity-70">
                          ({formatRelativeDate(log.createdAt)})
                        </span>
                      </TableCell>
                      <TableCell>
                        {log.actor ? (
                          <div className="min-w-0">
                            <span className="block truncate text-sm font-semibold text-foreground">
                              {log.actor.name}
                            </span>
                            <span className="block truncate font-mono text-xs text-muted-foreground">
                              @{log.actor.username || log.actor.email.split("@")[0]}
                            </span>
                          </div>
                        ) : (
                          <span className="font-mono text-xs text-muted-foreground/60 italic">
                            Guest / System
                          </span>
                        )}
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground md:hidden">
                          <span className="sm:hidden">{getActionBadge(log.action)}</span>
                          <span>{formatRelativeDate(log.createdAt)}</span>
                        </div>
                      </TableCell>
                      <TableCell className="hidden sm:table-cell">{getActionBadge(log.action)}</TableCell>
                      <TableCell className="hidden truncate font-mono text-xs text-muted-foreground @3xl/main:table-cell">
                        {log.targetId ? (
                          <span title={log.targetId}>
                            {log.targetType ? `${log.targetType}:` : ""}
                            {log.targetId.slice(0, 18)}
                            {log.targetId.length > 18 && "..."}
                          </span>
                        ) : (
                          <span className="text-muted-foreground/40 italic font-sans">—</span>
                        )}
                      </TableCell>
                      <TableCell className="hidden truncate font-mono text-xs text-muted-foreground @5xl/main:table-cell">
                        {log.ip || <span className="text-muted-foreground/40 italic font-sans">—</span>}
                      </TableCell>
                      <TableCell className="text-right">
                        <Button
                          variant="ghost"
                          size="icon"
                          onClick={() => setSelectedLog(log)}
                          className="size-10 cursor-pointer text-muted-foreground hover:bg-muted hover:text-foreground md:size-8"
                        >
                          <Eye className="size-4" />
                          <span className="sr-only">Inspect log entry</span>
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            {!isPending && page < totalPages && (
              <LoadMore
                hasMore
                status={moreStatus}
                error={moreError}
                onLoadMore={loadMore}
                loadedCount={logs.length}
                noun="logs"
              />
            )}
            </ScrollArea>
          </div>

          {!isPending && logs.length > 0 && (
            <p className="border-t border-border/40 px-3 py-3 text-xs text-muted-foreground sm:px-4">
              Showing {logs.length.toLocaleString()} of {total.toLocaleString()} logs
            </p>
          )}
        </CardContent>
      </Card>

      {/* Metadata Inspector Dialog */}
      <Dialog open={selectedLog !== null} onOpenChange={(open) => !open && setSelectedLog(null)}>
        {selectedLog && (
          <DialogContent className="sm:max-w-md">
            <DialogHeader className="pb-3 border-b border-border/80">
              <DialogTitle className="flex items-center gap-2 text-base font-semibold">
                <Info className="size-4 text-primary" /> Inspect Metadata
              </DialogTitle>
              <DialogDescription className="font-mono text-xs break-all">
                ID: {selectedLog.id}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 pt-3">
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div>
                  <span className="font-bold text-muted-foreground block">Action</span>
                  <span className="font-semibold text-foreground">{selectedLog.action}</span>
                </div>
                <div>
                  <span className="font-bold text-muted-foreground block">Target Type</span>
                  <span className="font-semibold text-foreground">{selectedLog.targetType || "—"}</span>
                </div>
              </div>

              <div className="space-y-1">
                <span className="text-xs font-medium text-muted-foreground">
                  Payload metadata
                </span>
                <div className="max-h-[40dvh] overflow-auto rounded border border-border/60 bg-muted/60 p-3 sm:p-4">
                  <pre className="font-mono text-xs leading-normal break-all whitespace-pre-wrap text-foreground">
                    {JSON.stringify(selectedLog.metadata, null, 2)}
                  </pre>
                </div>
              </div>
            </div>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
