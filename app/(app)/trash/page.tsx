import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { listDeletedFilesForUser } from "@/lib/file-list";
import { TrashClient } from "./trash-client";
import { Trash2Icon } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function TrashPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  // First page only; older entries stream in from GET /api/files?view=trash.
  const { files, nextCursor } = await listDeletedFilesForUser({
    id: session.user.id,
    role: session.user.role as string,
  });

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Trash2Icon />}
        title="Recycle Bin"
        description="Files you deleted are kept here for 30 days. Restore them before they are permanently removed."
      />

      <TrashClient initialFiles={files} initialCursor={nextCursor} />
    </div>
  );
}
