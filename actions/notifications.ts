"use server";

import { z } from "zod";
import { api, call } from "@/lib/api/client";
import { safeAction } from "@/lib/result";

/**
 * Notification actions: thin wrappers over the Rust API (RUST_MIGRATION.md R12.2). Zod is a
 * cheap first pass for the UX message; Rust re-validates and its error is returned as-is.
 */

const getNotificationsSchema = z.object({
  unreadOnly: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(50),
  /** Id of the last notification seen, for keyset pagination. */
  cursor: z.string().optional(),
});

const markAsReadSchema = z.object({
  notificationId: z.string().min(1),
});

/**
 * Notifications of the current user, newest first, optionally unread only, keyset-paged by
 * `cursor` (`GET /api/v1/notifications`). Timestamps come back as `Date`s, as before.
 */
export const getNotifications = safeAction(async (
  payload?: Partial<z.infer<typeof getNotificationsSchema>>,
) => {
  const query = getNotificationsSchema.parse(payload ?? {});
  const page = await call(api.GET("/api/v1/notifications", { params: { query } }));
  return {
    notifications: page.notifications.map((n) => ({
      id: n.id,
      type: n.type,
      message: n.message,
      readAt: n.readAt ? new Date(n.readAt) : null,
      createdAt: new Date(n.createdAt),
      file: n.file ?? null,
    })),
    nextCursor: page.nextCursor ?? undefined,
  };
});

/** Mark one of the caller's notifications read (`POST /api/v1/notifications/{id}/read`). */
export const markAsRead = safeAction(async (payload: z.infer<typeof markAsReadSchema>) => {
  const { notificationId } = markAsReadSchema.parse(payload);
  return call(
    api.POST("/api/v1/notifications/{id}/read", { params: { path: { id: notificationId } } }),
  );
});

/** Mark all of the caller's unread notifications read (`POST /api/v1/notifications/read-all`). */
export const markAllRead = safeAction(async () => {
  return call(api.POST("/api/v1/notifications/read-all"));
});

/** Unread notifications of the caller, for the badge (`GET /api/v1/notifications/unread-count`). */
export const getUnreadCount = safeAction(async (): Promise<number> => {
  const { count } = await call(api.GET("/api/v1/notifications/unread-count"));
  return count;
});
