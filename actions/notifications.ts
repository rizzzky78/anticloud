"use server";

import { z } from "zod";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth-context";
import { AppError, safeAction } from "@/lib/result";

// ─── Schemas ─────────────────────────────────────────────────────────────────

const getNotificationsSchema = z.object({
  unreadOnly: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(), // cuid of last notification for cursor pagination
});

const markAsReadSchema = z.object({
  notificationId: z.string().min(1),
});

// ─── Actions ─────────────────────────────────────────────────────────────────

/**
 * Fetch notifications for the currently authenticated user.
 *
 * - Ordered newest first.
 * - Optionally filter to unread only (`readAt IS NULL`).
 * - Cursor-based pagination via `cursor` (last notification id seen).
 */
export const getNotifications = safeAction(async (
  payload?: Partial<z.infer<typeof getNotificationsSchema>>,
) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { unreadOnly, limit, cursor } = getNotificationsSchema.parse(payload ?? {});

  // Keyset pagination on (createdAt, id): stable under inserts and ties.
  // One extra row tells us whether another page exists.
  const rows = await db.notification.findMany({
    where: {
      userId: session.user.id,
      ...(unreadOnly ? { readAt: null } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    take: limit + 1,
    select: {
      id: true,
      type: true,
      message: true,
      readAt: true,
      createdAt: true,
      file: {
        select: {
          id: true,
          displayName: true,
        },
      },
    },
  });

  const notifications = rows.slice(0, limit);
  const nextCursor =
    rows.length > limit ? notifications[notifications.length - 1]?.id : undefined;

  return { notifications, nextCursor };
});

/**
 * Mark a single notification as read.
 *
 * Ownership is enforced — a user can only read their own notifications.
 */
export const markAsRead = safeAction(async (payload: z.infer<typeof markAsReadSchema>) => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  const { notificationId } = markAsReadSchema.parse(payload);

  // One conditional write: ownership and "not yet read" are part of the
  // filter, so it is idempotent and can't touch someone else's row.
  const { count } = await db.notification.updateMany({
    where: { id: notificationId, userId: session.user.id, readAt: null },
    data: { readAt: new Date() },
  });
  if (count === 0) {
    const exists = await db.notification.count({
      where: { id: notificationId, userId: session.user.id },
    });
    if (!exists) throw AppError.notFound("Notification not found");
  }

  return { success: true };
});

/**
 * Mark ALL unread notifications for the current user as read.
 */
export const markAllRead = safeAction(async () => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  await db.notification.updateMany({
    where: {
      userId: session.user.id,
      readAt: null,
    },
    data: { readAt: new Date() },
  });

  return { success: true };
});

/**
 * Count unread notifications for the current user (badge helper).
 */
export const getUnreadCount = safeAction(async (): Promise<number> => {
  const session = await getCurrentUser();
  if (!session) throw AppError.unauthorized();

  return await db.notification.count({
    where: {
      userId: session.user.id,
      readAt: null,
    },
  });
});
