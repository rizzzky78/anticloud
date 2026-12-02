import { notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { getAuditLogs } from "@/actions/audit";
import { unwrap } from "@/lib/result";
import { AuditClient } from "./audit-client";
import { FileText } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

export default async function AdminAuditPage() {
  const session = await getCurrentUser();
  const currentUser = session?.user;

  // Audit dashboard is restricted strictly to SUPERADMIN
  if (!currentUser || currentUser.role !== "SUPERADMIN") {
    notFound();
  }

  // Fetch initial page of logs
  const result = unwrap(await getAuditLogs({
    page: 1,
    limit: 25,
  }));

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<FileText />}
        title="Security Audit Logs"
        description="Monitor access patterns, privilege changes, and file system mutations."
      />

      <AuditClient
        initialLogs={result.logs as any}
        initialTotal={result.total}
        initialTotalPages={result.totalPages}
        initialActionTypes={result.actionTypes}
      />
    </div>
  );
}
