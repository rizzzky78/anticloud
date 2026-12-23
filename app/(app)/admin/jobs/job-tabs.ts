import type { components } from "@/lib/api/schema";

/** Console tabs and the job status each one lists; `undefined` = every status. */
export const JOB_TABS = {
  all: undefined,
  pending: "PENDING",
  running: "RUNNING",
  completed: "COMPLETED",
  failed: "FAILED",
  dlq: "DEAD_LETTER",
} as const satisfies Record<string, components["schemas"]["JobStatus"] | undefined>;

export type JobTab = keyof typeof JOB_TABS;

/** Jobs per request. */
export const JOBS_PAGE_SIZE = 50;
