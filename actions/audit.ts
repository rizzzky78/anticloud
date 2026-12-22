"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Audit log action: a thin wrapper over the Rust API (RUST_MIGRATION.md R12.2). Zod is a
 * cheap first pass; Rust enforces SUPERADMIN, filters, pages and caches the action types, and
 * its error is returned as-is.
 */

const auditQuerySchema = z.object({
  actorQuery: z.string().optional(),
  targetId: z.string().optional(),
  action: z.string().optional(),
  /** ISO string. */
  startDate: z.string().optional(),
  /** ISO string. */
  endDate: z.string().optional(),
  page: z.number().int().min(1).max(10_000).default(1),
  limit: z.number().int().min(1).max(100).default(25),
});

export type AuditQueryInput = z.infer<typeof auditQuerySchema>;

/**
 * Audit logs, newest first, offset-paged, SUPERADMIN only (`GET /api/v1/admin/audit`). Rows
 * keep the TS shape: every column present (`null` when unset) and `createdAt` as ISO string.
 */
export const getAuditLogs = safeAction(async (payload: unknown) => {
  const query = auditQuerySchema.parse(payload ?? {});
  const result = await call(api.GET("/api/v1/admin/audit", { params: { query } }));
  return {
    ...result,
    logs: result.logs.map((log) => ({
      id: log.id,
      actorId: log.actorId ?? null,
      action: log.action,
      targetType: log.targetType ?? null,
      targetId: log.targetId ?? null,
      ip: log.ip ?? null,
      metadata: log.metadata ?? null,
      createdAt: log.createdAt,
      actor: log.actor
        ? {
            id: log.actor.id,
            name: log.actor.name,
            email: log.actor.email,
            username: log.actor.username ?? null,
            image: log.actor.image ?? null,
          }
        : null,
    })),
  };
});
