import { notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { JobsClient } from "./jobs-client";
import { BriefcaseIcon } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

/** The console shows the newest jobs of every type and state. */
const RECENT_JOBS = 50;

export default async function AdminJobsPage() {
  const session = await getCurrentUser();
  const currentUser = session?.user;

  // Jobs dashboard is restricted to SUPERADMIN
  if (!currentUser || currentUser.role !== "SUPERADMIN") {
    notFound();
  }

  /** Recent jobs plus the queue depth and cache hit rate telemetry, in one call. */
  const page = await call(
    api.GET("/api/v1/admin/jobs", { params: { query: { limit: RECENT_JOBS } } }),
  );

  const serializedJobs = page.jobs.map((j) => ({
    id: j.id,
    type: j.type,
    status: j.status,
    payload: j.payload,
    attempts: j.attempts,
    maxAttempts: j.maxAttempts,
    result: j.result ?? null,
    error: j.error ?? null,
    startedAt: j.startedAt ?? null,
    completedAt: j.completedAt ?? null,
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
  }));

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<BriefcaseIcon />}
        title="Background Jobs Console"
        description="Monitor system tasks, retries, and check Dead Letter Queues (DLQ)."
      />

      <JobsClient
        initialJobs={serializedJobs}
        queueDepth={page.queueDepth}
        cacheHitRate={page.cacheHitRate}
      />
    </div>
  );
}
