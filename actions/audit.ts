"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";
import { getJSON, setJSON } from "@/lib/cache";

const auditQuerySchema = z.object({
  actorQuery: z.string().optional(),
  targetId: z.string().optional(),
  action: z.string().optional(),
  startDate: z.string().optional(), // ISO string
  endDate: z.string().optional(),   // ISO string
  page: z.number().int().min(1).max(10_000).default(1),
  limit: z.number().int().min(1).max(100).default(25),
});

export type AuditQueryInput = z.infer<typeof auditQuerySchema>;

const ACTION_TYPES_KEY = "audit:action-types";
const ACTION_TYPES_TTL_SECONDS = 10 * 60;

/**
 * Distinct audit actions for the filter dropdown. Grouping the whole
 * append-only table on every page view is the expensive part of this screen,
 * and the set barely changes, so it is cached briefly.
 */
async function listActionTypes(): Promise<string[]> {
  const cached = await getJSON<string[]>(ACTION_TYPES_KEY).catch(() => null);
  if (cached) return cached;
  // groupBy runs GROUP BY in SQL (findMany `distinct` dedupes in memory).
  const rows = await db.auditLog.groupBy({ by: ["action"], orderBy: { action: "asc" } });
  const actions = rows.map((r) => r.action);
  await setJSON(ACTION_TYPES_KEY, actions, ACTION_TYPES_TTL_SECONDS).catch(() => {});
  return actions;
}

/**
 * Fetch audit logs. Restricted strictly to SUPERADMIN.
 * Composes filters into a single query.
 */
export const getAuditLogs = safeAction(async (payload: unknown) => {
  const session = await getCurrentUser();
  if (!session || session.user.role !== "SUPERADMIN") {
    throw AppError.forbidden("Superadmin access required");
  }

  const parsed = auditQuerySchema.parse(payload ?? {});
  const { actorQuery, targetId, action, startDate, endDate, page, limit } = parsed;

  const where: any = {};

  // Action filter
  if (action && action !== "all") {
    where.action = action;
  }

  // Target ID filter
  if (targetId) {
    where.targetId = targetId;
  }

  // Date range filter
  if (startDate || endDate) {
    where.createdAt = {};
    if (startDate) {
      where.createdAt.gte = new Date(startDate);
    }
    if (endDate) {
      // Set to end of day if it's just a date
      const end = new Date(endDate);
      where.createdAt.lte = end;
    }
  }

  // Actor search (by name, email, or username)
  if (actorQuery) {
    where.actor = {
      OR: [
        { name: { contains: actorQuery, mode: "insensitive" } },
        { email: { contains: actorQuery, mode: "insensitive" } },
        { username: { contains: actorQuery, mode: "insensitive" } },
      ],
    };
  }

  const offset = (page - 1) * limit;

  const [logs, total, actionTypes] = await Promise.all([
    db.auditLog.findMany({
      where,
      include: {
        actor: {
          select: {
            id: true,
            name: true,
            email: true,
            username: true,
            image: true,
          },
        },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit,
    }),
    db.auditLog.count({ where }),
    listActionTypes(),
  ]);

  return {
    logs: logs.map((log) => ({
      ...log,
      createdAt: log.createdAt.toISOString(),
    })),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    actionTypes,
  };
});
