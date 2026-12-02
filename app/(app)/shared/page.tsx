import { redirect } from "next/navigation";
import { Share2Icon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { listFoldersSharedWithMe, listSharedByMe, listSharedWithMe } from "@/lib/shares";
import { SharedClient } from "./shared-client";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function SharedPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const [withMe, byMe, folders] = await Promise.all([
    listSharedWithMe(session.user.id),
    listSharedByMe(session.user.id),
    listFoldersSharedWithMe(session.user.id),
  ]);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<Share2Icon />}
        title="Shared"
        description="Files colleagues shared with you, and files you are sharing with others."
      />

      <SharedClient withMe={withMe} byMe={byMe} folders={folders} />
    </div>
  );
}
