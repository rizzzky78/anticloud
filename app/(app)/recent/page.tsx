import { redirect } from "next/navigation";
import { ClockIcon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { listRecentFilesPage, listUserFolderPaths } from "@/lib/file-list";
import { FileList } from "@/components/file-list";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function RecentPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const user = { id: session.user.id, role: session.user.role as string };
  const [{ buckets, nextCursor }, folderPaths] = await Promise.all([
    listRecentFilesPage(user),
    listUserFolderPaths(user),
  ]);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<ClockIcon />}
        title="Recent"
        description="Files you uploaded, opened or edited in the last 30 days."
      />

      {buckets.length === 0 ? (
        <EmptyState
          icon={<ClockIcon className="size-10 text-muted-foreground" />}
          title="No recent activity"
          description="Files you work with will show up here."
        />
      ) : (
        <FileList
          buckets={buckets}
          nextCursor={nextCursor}
          pageUrl="/api/files?view=recent"
          folderPaths={folderPaths}
          userId={user.id}
          userRole={user.role}
          currentFolderPath="/"
          title="Recent"
        />
      )}
    </div>
  );
}
