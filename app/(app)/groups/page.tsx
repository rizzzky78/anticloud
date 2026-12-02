import { redirect } from "next/navigation";
import { UsersRoundIcon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { listGroups } from "@/actions/groups";
import { unwrap } from "@/lib/result";
import { GroupsClient } from "./groups-client";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function GroupsPage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const groups = unwrap(await listGroups());
  const role = session.user.role as string;

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<UsersRoundIcon />}
        title="Groups"
        description="Teams and departments. Share a file with a group to give every member access at once."
      />

      <GroupsClient
        initialGroups={groups}
        currentUserId={session.user.id}
        isAdmin={role === "ADMIN" || role === "SUPERADMIN"}
      />
    </div>
  );
}
