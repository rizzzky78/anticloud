import { notFound } from "next/navigation";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { JobsClient } from "./jobs-client";
import { JOB_TABS, JOBS_PAGE_SIZE, type JobTab } from "./job-tabs";
import { BriefcaseIcon } from "lucide-react";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

/** Newest jobs of one tab, plus the queue depth and cache hit rate telemetry. */
async function firstPage(tab: JobTab) {
  const page = await call(
    api.GET("/api/v1/admin/jobs", {
      params: { query: { limit: JOBS_PAGE_SIZE, status: JOB_TABS[tab] } },
    }),
  );
  return {
    queueDepth: page.queueDepth,
    cacheHitRate: page.cacheHitRate,
    nextCursor: page.nextCursor ?? null,
    jobs: page.jobs.map((j) => ({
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
    })),
  };
}

export default async function AdminJobsPage() {
  const session = await getCurrentUser();
  const currentUser = session?.user;

  // Jobs dashboard is restricted to SUPERADMIN
  if (!currentUser || currentUser.role !== "SUPERADMIN") {
    notFound();
  }

  const [all, pending, running, completed, failed, dlq] = await Promise.all([
    firstPage("all"),
    firstPage("pending"),
    firstPage("running"),
    firstPage("completed"),
    firstPage("failed"),
    firstPage("dlq"),
  ]);

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<BriefcaseIcon />}
        title="Background Jobs Console"
        description="Monitor system tasks, retries, and check Dead Letter Queues (DLQ)."
      />

      <JobsClient
        pages={{ all, pending, running, completed, failed, dlq }}
        queueDepth={all.queueDepth}
        cacheHitRate={all.cacheHitRate}
      />
    </div>
  );
}
