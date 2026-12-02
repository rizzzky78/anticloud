import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { listDeletedFilesForUser } from "@/lib/file-list";
import { TrashClient } from "./trash-client";
import { Trash2Icon } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";

export const dynamic = "force-dynamic";

export default async function TrashPage({
  searchParams,
}: {
  searchParams: Promise<{ cursor?: string }>;
}) {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const { cursor } = await searchParams;
  const { files, nextCursor } = await listDeletedFilesForUser(
    { id: session.user.id, role: session.user.role as string },
    { cursor },
  );

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Trash2Icon />}
        title="Recycle Bin"
        description="Files you deleted are kept here for 30 days. Restore them before they are permanently removed."
      />

      {/* Keyed by page so client state resets when the page changes. */}
      <TrashClient key={cursor ?? "first"} initialFiles={files} />

      {(cursor || nextCursor) && (
        <div className="flex justify-center gap-2 border-t pt-4">
          {cursor && (
            <Button asChild variant="outline" size="sm">
              <Link href="/trash">Newest</Link>
            </Button>
          )}
          {nextCursor && (
            <Button asChild variant="outline" size="sm">
              <Link href={`/trash?cursor=${encodeURIComponent(nextCursor)}`}>Older</Link>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
