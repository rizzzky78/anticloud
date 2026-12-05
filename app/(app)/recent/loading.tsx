import { FileListSkeleton, PageHeaderSkeleton, PageSkeleton } from "@/components/loading-rows";

export default function RecentLoading() {
  return (
    <PageSkeleton>
      <PageHeaderSkeleton />
      <FileListSkeleton rows={10} />
    </PageSkeleton>
  );
}
