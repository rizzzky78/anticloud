import { getCurrentUser } from "@/lib/auth-context";
import { getUsers } from "@/actions/users";
import { searchTerm } from "@/lib/list-query";
import { unwrap } from "@/lib/result";
import { UsersTableClient } from "./users-table-client";
import { UsersIcon } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function AdminUsersPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[] }>;
}) {
  const q = searchTerm((await searchParams).q);
  const session = await getCurrentUser();
  const currentUser = session?.user;
  const { users, nextCursor } = unwrap(await getUsers({ q }));

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<UsersIcon />}
        title="Users & Accounts"
        description="Create accounts, manage roles and storage, and disable or remove users."
      />

      <UsersTableClient
        initialUsers={users}
        initialCursor={nextCursor}
        query={q}
        currentUserRole={currentUser?.role as string}
        currentUserId={currentUser?.id as string}
      />
    </div>
  );
}
