import { Skeleton } from "@/components/ui/skeleton";
import { PageHeaderSkeleton, PageSkeleton, TableCardSkeleton } from "@/components/loading-rows";

// Mirrors shared-client.tsx: tabs + name filter, then the "With me" table.
export default function SharedLoading() {
  return (
    <PageSkeleton>
      <PageHeaderSkeleton />
      <div className="space-y-4">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
          <Skeleton className="h-9 w-full rounded-lg sm:w-52" />
          <Skeleton className="h-9 w-full rounded-md sm:max-w-xs" />
        </div>
        <TableCardSkeleton
          rows={8}
          cols={[
            "hidden w-44 sm:table-cell",
            "hidden w-40 md:table-cell",
            "hidden w-24 @3xl/main:table-cell",
            "hidden w-28 sm:table-cell",
          ]}
        />
      </div>
    </PageSkeleton>
  );
}
