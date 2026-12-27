import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { present } from "@/lib/api/types";
import { TrashClient } from "./trash-client";
import { Trash2Icon } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function TrashPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  // First page only; older entries stream in from GET /api/files?view=trash.
  const page = await call(api.GET("/api/files", { params: { query: { view: "trash" } } }));
  if (!("files" in page)) throw new Error("GET /api/files?view=trash answered without files");
  const { files, nextCursor } = present(page);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Trash2Icon />}
        title="Recycle Bin"
        description="Deleted files you own or manage are kept here for 30 days. Restore them before they are permanently removed."
      />

      <TrashClient initialFiles={files} initialCursor={nextCursor} />
    </div>
  );
}
