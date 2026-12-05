import { Skeleton } from "@/components/ui/skeleton";
import {
  FileRowsSkeleton,
  LoadingRows,
  PageHeaderSkeleton,
  PageSkeleton,
} from "@/components/loading-rows";

// Mirrors search/page.tsx: search bar, results column and the filter sidebar.
export default function SearchLoading() {
  return (
    <PageSkeleton className="gap-5 sm:gap-6">
      <PageHeaderSkeleton />
      <div className="flex items-center gap-2 sm:gap-3">
        <Skeleton className="h-10 flex-1 rounded-md" />
        <Skeleton className="size-10 shrink-0 rounded-md @3xl/main:hidden" />
      </div>
      <div className="grid flex-1 grid-cols-1 items-start gap-6 @3xl/main:grid-cols-4 @3xl/main:gap-8">
        <div className="flex min-w-0 flex-col gap-3 @3xl/main:col-span-3">
          <Skeleton className="h-3 w-32" />
          <FileRowsSkeleton rows={8} />
        </div>
        <div className="hidden rounded-xl border bg-card p-5 shadow-xs @3xl/main:col-span-1 @3xl/main:block">
          <Skeleton className="mb-4 h-5 w-20" />
          <LoadingRows rows={4} />
        </div>
      </div>
    </PageSkeleton>
  );
}
