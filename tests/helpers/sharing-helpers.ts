import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { setHeader } from "./request-context";
import type { TestUser } from "./users";

/**
 * Helpers for the access-control / sharing integration tests
 * (tests/integration/sharing/**). Everything goes through real rows, Redis
 * and MinIO; these only shorten the repetitive parts.
 */

/** The URL token at the end of a share link URL (`<origin>/s/<token>`). */
export function tokenOf(item: { url: string }): string {
  const token = new URL(item.url).pathname.split("/").pop();
  if (!token) throw new Error(`no token in ${item.url}`);
  return token;
}

/** Pretend the next calls come from another client address. */
export function fromIp(ip: string): void {
  setHeader("x-client-ip", ip);
  setHeader("x-forwarded-for", ip);
}

/** `{ id, role }` shape the permission resolver expects. */
export function accessUser(user: Pick<TestUser, "id" | "role">): { id: string; role: Role } {
  return { id: user.id, role: user.role };
}

/** Audit rows for an action, oldest first. */
export function auditRows(action: string, targetId?: string) {
  return db.auditLog.findMany({
    where: { action, ...(targetId ? { targetId } : {}) },
    orderBy: { createdAt: "asc" },
  });
}

/** Notifications a user received, newest first. */
export function notificationsOf(userId: string) {
  return db.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" } });
}

/** ISO timestamp `ms` from now (positive = future). */
export function isoIn(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

export const HOUR = 60 * 60 * 1000;
export const DAY = 24 * HOUR;

/** Read a streamed Response body into a Buffer. */
export async function bodyBytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}
