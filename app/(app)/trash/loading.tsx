import { Skeleton } from "@/components/ui/skeleton";
import { PageHeaderSkeleton, PageSkeleton, TableCardSkeleton } from "@/components/loading-rows";

// Mirrors trash-client.tsx: filter input, then the deleted-files table.
export default function TrashLoading() {
  return (
    <PageSkeleton>
      <PageHeaderSkeleton />
      <div className="space-y-4">
        <Skeleton className="h-9 w-full max-w-sm rounded-md" />
        <TableCardSkeleton
          rows={8}
          cols={[
            "hidden w-24 sm:table-cell",
            "hidden w-36 @3xl/main:table-cell",
            "hidden w-36 md:table-cell",
          ]}
        />
      </div>
    </PageSkeleton>
  );
}
