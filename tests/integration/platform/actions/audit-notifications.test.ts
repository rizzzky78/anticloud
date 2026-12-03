import { beforeAll, describe, expect, it } from "vitest";
import { getAuditLogs } from "@/actions/audit";
import { getNotifications, getUnreadCount, markAllRead, markAsRead } from "@/actions/notifications";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { notify } from "@/lib/notify";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";

let superadmin: TestUser;
let admin: TestUser;
let alice: TestUser;

beforeAll(async () => {
  superadmin = await createUser({ role: "SUPERADMIN", name: "Sue Perior" });
  admin = await createUser({ role: "ADMIN" });
  alice = await createUser({ name: "Alice Liddell", username: "alice_audit" });
});

describe("actions/audit getAuditLogs", () => {
  it("is restricted to SUPERADMIN", async () => {
    actAsAnonymous();
    expectErr(await getAuditLogs({}), "FORBIDDEN", "Superadmin access required");
    actAs(admin);
    expectErr(await getAuditLogs({}), "FORBIDDEN");
    actAs(alice);
    expectErr(await getAuditLogs({}), "FORBIDDEN");
  });

  it("lists newest first with actor details, totals and paging", async () => {
    const base = new Date("2026-01-01T00:00:00Z").getTime();
    await db.auditLog.createMany({
      data: Array.from({ length: 7 }, (_, i) => ({
        actorId: alice.id,
        action: "test.page",
        targetType: "file",
        targetId: `t-${i}`,
        createdAt: new Date(base + i * 1000),
      })),
    });
    actAs(superadmin);
    const page1 = expectOk(await getAuditLogs({ action: "test.page", limit: 3 }));
    expect(page1).toMatchObject({ total: 7, page: 1, limit: 3, totalPages: 3 });
    expect(page1.logs.map((l) => l.targetId)).toEqual(["t-6", "t-5", "t-4"]);
    expect(page1.logs[0].actor).toMatchObject({ id: alice.id, name: "Alice Liddell", username: "alice_audit" });
    expect(typeof page1.logs[0].createdAt).toBe("string");

    const page3 = expectOk(await getAuditLogs({ action: "test.page", limit: 3, page: 3 }));
    expect(page3.logs.map((l) => l.targetId)).toEqual(["t-0"]);
    expect(page3.actionTypes).toContain("test.page");
  });

  it("filters by target, date range and actor (name, email or username)", async () => {
    await db.auditLog.createMany({
      data: [
        { actorId: superadmin.id, action: "test.filter", targetId: "f-1", createdAt: new Date("2026-03-01T10:00:00Z") },
        { actorId: alice.id, action: "test.filter", targetId: "f-2", createdAt: new Date("2026-03-05T10:00:00Z") },
        { actorId: null, action: "test.filter", targetId: "f-3", createdAt: new Date("2026-03-10T10:00:00Z") },
      ],
    });
    actAs(superadmin);
    const ids = async (q: Record<string, unknown>) =>
      expectOk(await getAuditLogs({ action: "test.filter", ...q })).logs.map((l) => l.targetId);

    expect(await ids({})).toEqual(["f-3", "f-2", "f-1"]);
    expect(await ids({ targetId: "f-2" })).toEqual(["f-2"]);
    expect(await ids({ startDate: "2026-03-04T00:00:00Z" })).toEqual(["f-3", "f-2"]);
    expect(await ids({ endDate: "2026-03-06T00:00:00Z" })).toEqual(["f-2", "f-1"]);
    expect(await ids({ startDate: "2026-03-02T00:00:00Z", endDate: "2026-03-06T00:00:00Z" })).toEqual(["f-2"]);
    expect(await ids({ actorQuery: "ALICE" })).toEqual(["f-2"]);
    expect(await ids({ actorQuery: superadmin.email })).toEqual(["f-1"]);
    expect(await ids({ actorQuery: "alice_aud" })).toEqual(["f-2"]);
    // "all" means no action filter.
    const all = expectOk(await getAuditLogs({ action: "all", targetId: "f-3" }));
    expect(all.logs.map((l) => l.actor)).toEqual([null]);
  });

  it("caches the action-type list in Redis", async () => {
    actAs(superadmin);
    expectOk(await getAuditLogs({}));
    const cached = JSON.parse((await redis.get("audit:action-types"))!) as string[];
    expect(cached).toEqual([...cached].sort());
    expect(await redis.ttl("audit:action-types")).toBeGreaterThan(0);

    // A stale cache is served until it expires.
    await db.auditLog.create({ data: { action: "zzz.new_after_cache" } });
    expect(expectOk(await getAuditLogs({})).actionTypes).not.toContain("zzz.new_after_cache");
    await redis.del("audit:action-types");
    expect(expectOk(await getAuditLogs({})).actionTypes).toContain("zzz.new_after_cache");
  });

  it("validates paging input", async () => {
    actAs(superadmin);
    expectErr(await getAuditLogs({ page: 0 }), "BAD_REQUEST");
    expectErr(await getAuditLogs({ limit: 101 }), "BAD_REQUEST");
    expectErr(await getAuditLogs({ page: 1.5 }), "BAD_REQUEST");
    expect(expectOk(await getAuditLogs(undefined)).limit).toBe(25);
  });
});

describe("actions/notifications", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    expectErr(await getNotifications(), "UNAUTHORIZED");
    expectErr(await markAsRead({ notificationId: "x" }), "UNAUTHORIZED");
    expectErr(await markAllRead(), "UNAUTHORIZED");
    expectErr(await getUnreadCount(), "UNAUTHORIZED");
  });

  it("lists only the caller's notifications, newest first, with the file", async () => {
    const bob = await createUser();
    const carol = await createUser();
    actAs(bob);
    const file = await uploadFile({ name: "report.pdf" });
    await notify([bob.id], { type: "SHARE", message: "first", fileId: file.id });
    await notify([bob.id], { type: "NOTE", message: "second" });
    await notify([carol.id], { type: "MENTION", message: "not yours" });

    actAs(bob);
    const { notifications, nextCursor } = expectOk(await getNotifications());
    expect(notifications.map((n) => n.message)).toEqual(["second", "first"]);
    expect(notifications[1]).toMatchObject({ type: "SHARE", readAt: null, file: { id: file.id, displayName: "report.pdf" } });
    expect(notifications[0].file).toBeNull();
    expect(nextCursor).toBeUndefined();
    expect(expectOk(await getUnreadCount())).toBe(2);
  });

  it("paginates with a cursor without gaps or repeats", async () => {
    const dave = await createUser();
    for (let i = 0; i < 5; i++) await notify([dave.id], { type: "JOB", message: `n${i}` });
    actAs(dave);
    const p1 = expectOk(await getNotifications({ limit: 2 }));
    expect(p1.notifications).toHaveLength(2);
    expect(p1.nextCursor).toBe(p1.notifications[1].id);
    const p2 = expectOk(await getNotifications({ limit: 2, cursor: p1.nextCursor }));
    const p3 = expectOk(await getNotifications({ limit: 2, cursor: p2.nextCursor }));
    expect(p3.nextCursor).toBeUndefined();
    const all = [...p1.notifications, ...p2.notifications, ...p3.notifications].map((n) => n.message);
    expect(all.sort()).toEqual(["n0", "n1", "n2", "n3", "n4"]);
  });

  it("marks one as read idempotently and filters unread", async () => {
    const erin = await createUser();
    await notify([erin.id], { type: "GROUP", message: "a" });
    await notify([erin.id], { type: "GROUP", message: "b" });
    actAs(erin);
    const [newest] = expectOk(await getNotifications()).notifications;
    expect(expectOk(await markAsRead({ notificationId: newest.id }))).toEqual({ success: true });
    expectOk(await markAsRead({ notificationId: newest.id }));
    expect(expectOk(await getUnreadCount())).toBe(1);
    const unread = expectOk(await getNotifications({ unreadOnly: true })).notifications;
    expect(unread.map((n) => n.message)).toEqual(["a"]);
  });

  it("cannot mark someone else's notification", async () => {
    const owner = await createUser();
    const intruder = await createUser();
    await notify([owner.id], { type: "SHARE", message: "private" });
    const row = await db.notification.findFirstOrThrow({ where: { userId: owner.id } });
    actAs(intruder);
    expectErr(await markAsRead({ notificationId: row.id }), "NOT_FOUND", "Notification not found");
    expect((await db.notification.findUniqueOrThrow({ where: { id: row.id } })).readAt).toBeNull();
    expectErr(await markAsRead({ notificationId: "" }), "BAD_REQUEST");
  });

  it("markAllRead clears only the caller's unread notifications", async () => {
    const frank = await createUser();
    const gina = await createUser();
    await notify([frank.id, gina.id], { type: "FILE_UPDATE", message: "both" });
    actAs(frank);
    expectOk(await markAllRead());
    expect(expectOk(await getUnreadCount())).toBe(0);
    actAs(gina);
    expect(expectOk(await getUnreadCount())).toBe(1);
  });

  it("validates list options", async () => {
    actAs(alice);
    expectErr(await getNotifications({ limit: 0 }), "BAD_REQUEST");
    expectErr(await getNotifications({ limit: 101 }), "BAD_REQUEST");
  });
});
