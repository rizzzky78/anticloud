import { Skeleton } from "@/components/ui/skeleton";
import { FileListSkeleton, PageSkeleton } from "@/components/loading-rows";

// Mirrors files/page.tsx: title + sort/upload controls, folder grid, file rows.
export default function FilesLoading() {
  return (
    <PageSkeleton>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
        <Skeleton className="h-7 w-32 sm:h-8" />
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="h-10 w-40 rounded-md md:h-8" />
          <Skeleton className="h-10 w-24 rounded-md md:h-8" />
          <Skeleton className="h-10 w-28 rounded-md md:h-8" />
        </div>
      </div>
      <FileListSkeleton rows={10} folders={4} />
    </PageSkeleton>
  );
}
