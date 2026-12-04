import { describe, expect, it } from "vitest";
import { GET as cron } from "@/app/api/cron/expire/route";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { actAs, callRoute, createUser, readJson, uploadFile } from "../../../helpers";

function call(authorization?: string) {
  return callRoute(cron, { path: "/api/cron/expire", headers: authorization ? { authorization } : {} });
}

describe("GET /api/cron/expire", () => {
  it("rejects missing or wrong bearer secrets with 401", async () => {
    for (const auth of [undefined, "Bearer wrong", `Basic ${process.env.CRON_SECRET}`, process.env.CRON_SECRET!]) {
      const res = await call(auth);
      expect(res.status).toBe(401);
      expect(await res.text()).toBe("Unauthorized");
    }
  });

  it("runs the maintenance pass with the correct secret and reports counts", async () => {
    await redis.del("maintenance:lock", "maintenance:orphan-sweep");
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    await db.file.update({ where: { id }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const res = await call(`Bearer ${process.env.CRON_SECRET}`);
    expect(res.status).toBe(200);
    expect(await readJson(res)).toMatchObject({ success: true, ran: true, expired: 1, purged: 0 });
    expect((await db.file.findUniqueOrThrow({ where: { id } })).deletedAt).not.toBeNull();

    // While another pass holds the lock, the route reports ran: false.
    await redis.set("maintenance:lock", "other", "EX", 60);
    expect(await readJson(await call(`Bearer ${process.env.CRON_SECRET}`))).toMatchObject({ success: true, ran: false });
    await redis.del("maintenance:lock");
  });
});
