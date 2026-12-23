import { notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { RecycleBinClient } from "./recycle-bin-client";
import { Trash2Icon } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function AdminRecycleBinPage() {
  const session = await getCurrentUser();
  const currentUser = session?.user;

  // Recycle bin is restricted to SUPERADMIN
  if (!currentUser || currentUser.role !== "SUPERADMIN") {
    notFound();
  }

  /** Most recently deleted first; the client loads further pages as the list is scrolled. */
  const page = await call(api.GET("/api/v1/admin/recycle-bin"));
  const serializedFiles = page.files.map((f) => ({
    id: f.id,
    displayName: f.displayName,
    mimeType: f.mimeType,
    size: f.size,
    deletedAt: f.deletedAt,
    owner: f.owner ? { name: f.owner.name, email: f.owner.email } : null,
  }));

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Trash2Icon />}
        title="Recycle Bin"
        description="Recover soft-deleted files within their 30-day grace window."
      />

      <RecycleBinClient initialFiles={serializedFiles} initialCursor={page.nextCursor ?? null} />
    </div>
  );
}
