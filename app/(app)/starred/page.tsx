import { redirect } from "next/navigation";
import { StarIcon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { toFilePage } from "@/lib/api/types";
import { FileList } from "@/components/file-list";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function StarredPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const user = { id: session.user.id, role: session.user.role as string };
  const [page, folderPaths] = await Promise.all([
    call(api.GET("/api/files", { params: { query: { view: "starred" } } })),
    call(api.GET("/api/v1/folders/paths")),
  ]);
  /** The starred view always answers with buckets; the `{ files }` shape is the trash view's. */
  if (!("buckets" in page)) throw new Error("GET /api/files answered without buckets");
  const { buckets, nextCursor } = toFilePage(page);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<StarIcon />}
        title="Starred"
        description="Files you marked with a star for quick access."
      />

      {buckets.length === 0 ? (
        <EmptyState
          icon={<StarIcon className="size-10 text-muted-foreground" />}
          title="No starred files"
          description="Star a file from its row or detail page to keep it here."
        />
      ) : (
        <FileList
          buckets={buckets}
          nextCursor={nextCursor}
          pageUrl="/api/files?view=starred"
          folderPaths={folderPaths}
          userId={user.id}
          userRole={user.role}
          currentFolderPath="/"
          title="Starred"
          starredOnly
        />
      )}
    </div>
  );
}
