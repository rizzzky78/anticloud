"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Background jobs (R12.2): thin wrappers over the Rust API. Rust restricts a job to its
 * enqueuer, editors of its file and admins, hides raw worker errors and storage keys from
 * non-admins, and allows retries to SUPERADMIN only.
 */

const getJobSchema = z.object({ jobId: z.string().min(1) });

/** Retrieve a background job's status. */
export const getJob = safeAction(async (payload: unknown) => {
  const { jobId } = getJobSchema.parse(payload);
  return call(api.GET("/api/v1/jobs/{id}", { params: { path: { id: jobId } } }));
});

/** Re-queue a FAILED or DEAD_LETTER job. SUPERADMIN only. */
export const retryDeadJob = safeAction(async (payload: unknown) => {
  const { jobId } = getJobSchema.parse(payload);
  return call(api.POST("/api/v1/admin/jobs/{id}/retry", { params: { path: { id: jobId } } }));
});
