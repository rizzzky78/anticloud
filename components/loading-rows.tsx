import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

interface LoadingRowsProps {
  rows?: number;
  className?: string;
}

export function LoadingRows({ rows = 5, className }: LoadingRowsProps) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-10 w-full rounded-md" />
      ))}
    </div>
  );
}

/**
 * Placeholder rows shaped like `FileRow` (checkbox, thumbnail + name, size,
 * access badges, created date, actions) in list view, or file cards in grid
 * view. Column widths and breakpoints mirror `FileList`'s table.
 */
export function FileRowsSkeleton({
  rows = 6,
  view = "list",
  className,
}: {
  rows?: number;
  view?: "list" | "grid";
  className?: string;
}) {
  if (view === "grid") {
    return (
      <div
        aria-hidden
        className={cn(
          "grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-3 sm:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] sm:gap-4",
          className,
        )}
      >
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex flex-col overflow-hidden rounded-xl border bg-card shadow-xs">
            <Skeleton className="h-[110px] rounded-none" />
            <div className="flex items-center gap-2 py-2 pr-1 pl-3">
              <Skeleton className="size-4 shrink-0 rounded" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-12" />
              </div>
              <Skeleton className="size-8 shrink-0 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div aria-hidden className={cn("overflow-hidden rounded-xl border bg-card shadow-xs", className)}>
      <Table className="table-fixed">
        <TableBody>
          {Array.from({ length: rows }).map((_, i) => (
            <TableRow key={i} className="hover:bg-transparent">
              <TableCell className="w-11 py-0 pr-0 pl-1 sm:w-12 sm:pl-2">
                <div className="flex size-10 items-center justify-center">
                  <Skeleton className="size-4 rounded-[4px]" />
                </div>
              </TableCell>
              <TableCell className="py-2 pr-2 pl-2 sm:pl-3">
                <div className="flex min-w-0 items-center gap-3">
                  <Skeleton className="size-9 shrink-0 rounded" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <Skeleton className="h-4 w-3/5 max-w-xs" />
                    <Skeleton className="h-3 w-28 sm:hidden" />
                  </div>
                </div>
              </TableCell>
              <TableCell className="hidden w-24 py-2 sm:table-cell">
                <Skeleton className="h-4 w-14" />
              </TableCell>
              <TableCell className="hidden w-48 py-2 md:table-cell">
                <Skeleton className="h-5 w-16 rounded-full" />
              </TableCell>
              <TableCell className="hidden w-32 py-2 @3xl/main:table-cell">
                <Skeleton className="h-4 w-20" />
              </TableCell>
              <TableCell className="w-12 py-0 pr-1 pl-0 sm:w-14 sm:pr-2">
                <Skeleton className="ml-auto size-8 rounded-full" />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** `PageHeader` placeholder: optional icon, title, description and actions. */
export function PageHeaderSkeleton({
  icon = true,
  description = true,
  actions = 0,
}: {
  icon?: boolean;
  description?: boolean;
  /** Number of right-aligned control placeholders. */
  actions?: number;
}) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        <div className="flex items-center gap-2">
          {icon && <Skeleton className="size-5 rounded sm:size-6" />}
          <Skeleton className="h-7 w-36 sm:h-8" />
        </div>
        {description && <Skeleton className="h-4 w-full max-w-sm" />}
      </div>
      {actions > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {Array.from({ length: actions }).map((_, i) => (
            <Skeleton key={i} className="h-10 w-28 rounded-md md:h-8" />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Whole-list placeholder matching `FileList`: the "My Drive"/view-toggle bar,
 * an optional folder grid, a section label and file rows.
 */
export function FileListSkeleton({ rows = 8, folders = 0 }: { rows?: number; folders?: number }) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-5 sm:gap-6">
      <div className="flex items-center justify-between gap-3">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-11 w-[5.25rem] rounded-full md:h-10 md:w-[4.75rem]" />
      </div>
      {folders > 0 && (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-3 w-16" />
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,11rem),1fr))] gap-2 sm:gap-3">
            {Array.from({ length: folders }).map((_, i) => (
              <div key={i} className="flex min-h-12 items-center gap-3 rounded-xl border bg-card p-2.5 shadow-xs sm:p-3">
                <Skeleton className="size-8 shrink-0 rounded" />
                <Skeleton className="h-4 w-2/3" />
              </div>
            ))}
          </div>
        </div>
      )}
      <div className="flex flex-col gap-3">
        <Skeleton className="h-3 w-20" />
        <FileRowsSkeleton rows={rows} />
      </div>
    </div>
  );
}

/**
 * Card-wrapped table placeholder for the simpler file tables (Shared, Recycle
 * Bin): icon + two-line name, then `cols` meta columns hidden on small screens.
 */
export function TableCardSkeleton({
  rows = 8,
  cols = ["hidden w-24 sm:table-cell", "hidden w-36 md:table-cell"],
  action = true,
}: {
  rows?: number;
  /** Width/visibility classes for each meta column. */
  cols?: string[];
  action?: boolean;
}) {
  return (
    <div aria-hidden className="overflow-hidden rounded-xl border bg-card shadow-xs">
      <Table className="table-fixed">
        <TableBody>
          {Array.from({ length: rows }).map((_, i) => (
            <TableRow key={i} className="hover:bg-transparent">
              <TableCell>
                <div className="flex min-w-0 items-center gap-3">
                  <Skeleton className="size-8 shrink-0 rounded" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                    <Skeleton className="h-4 w-3/5 max-w-xs" />
                    <Skeleton className="h-3 w-24" />
                  </div>
                </div>
              </TableCell>
              {cols.map((c, j) => (
                <TableCell key={j} className={c}>
                  <Skeleton className="h-4 w-16" />
                </TableCell>
              ))}
              {action && (
                <TableCell className="w-28 sm:w-40">
                  <Skeleton className="ml-auto h-8 w-20 rounded-md" />
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

/** `role="status"` wrapper every route-level skeleton uses. */
export function PageSkeleton({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={cn("flex flex-1 flex-col gap-6", className)}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">Loading…</span>
      {children}
    </div>
  );
}
