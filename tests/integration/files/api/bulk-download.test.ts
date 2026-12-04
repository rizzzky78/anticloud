import { describe, expect, it } from "vitest";
import { POST as bulk } from "@/app/api/files/bulk-download/route";
import { GET as jobDownload } from "@/app/api/jobs/[id]/download/route";
import { unlockFile } from "@/actions/file-config";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { completeJob, enqueueJob } from "@/lib/jobs";
import { buildObjectKey, putObject, removeObject, KeyPrefix } from "@/lib/storage";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, readJson, uploadFile } from "../../../helpers";
import { auditCount, grantFile, readBytes, unzip } from "../../../helpers/files-core";

function post(json: unknown) {
  return callRoute(bulk, { method: "POST", path: "/api/files/bulk-download", json });
}

function getJob(id: string) {
  return callRoute(jobDownload, { path: `/api/jobs/${id}/download`, params: { id } });
}

describe("POST /api/files/bulk-download", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    const res = await post({ fileIds: ["x"] });
    expect(res.status).toBe(401);
    expect(await readJson(res)).toEqual({ code: "UNAUTHORIZED", message: "Authentication required" });
  });

  it("validates the body", async () => {
    const user = await createUser();
    actAs(user);
    const notJson = await callRoute(bulk, {
      method: "POST",
      path: "/api/files/bulk-download",
      body: "not json",
      headers: { "content-type": "application/json" },
    });
    expect(notJson.status).toBe(400);
    expect(await readJson(notJson)).toEqual({ code: "BAD_REQUEST", message: "Request body must be JSON" });

    for (const body of [{}, { fileIds: "a" }, { fileIds: [""] }, { fileIds: Array.from({ length: 1001 }, (_, i) => `id${i}`) }]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect((await readJson<{ code: string }>(res)).code).toBe("BAD_REQUEST");
    }
    const empty = await post({ fileIds: [] });
    expect(empty.status).toBe(400);
    expect(await readJson(empty)).toEqual({ code: "BAD_REQUEST", message: "No files selected" });
  });

  it("streams a ZIP of readable files with a manifest of exclusions", async () => {
    const owner = await createUser();
    const reader = await createUser();
    actAs(owner);
    const mine = await uploadFile({ name: "report.txt", content: "mine" });
    const twin = await uploadFile({ name: "report.txt", content: "twin", folderPath: "/other" });
    const priv = await uploadFile({ name: "private.txt", content: "secret" });
    const trashed = await uploadFile({ name: "trashed.txt", content: "gone" });
    await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    await grantFile(mine.id, reader.id, "VIEWER");
    await grantFile(twin.id, reader.id, "VIEWER");

    actAs(reader);
    const res = await post({ fileIds: [mine.id, twin.id, priv.id, trashed.id, "missing-id", mine.id] });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="archive.zip"');

    const entries = unzip(await readBytes(res));
    expect(entries.map((e) => e.name)).toEqual(["report.txt", "report (2).txt", "manifest.txt"]);
    expect(entries[0].data.toString()).toBe("mine");
    expect(entries[1].data.toString()).toBe("twin");
    expect(entries[2].data.toString()).toBe(
      "Bulk Download Manifest\n\n" +
        "[INCLUDED] report.txt\n" +
        "[INCLUDED] report.txt\n" +
        "[EXCLUDED] private.txt: Access denied\n" +
        "[EXCLUDED] trashed.txt: Access denied\n" +
        "[EXCLUDED] ID missing-id: File not found\n",
    );
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.bulk_download", actorId: reader.id } });
    expect(audit.metadata).toEqual({ fileIdsCount: 5, async: false });
  });

  it("notes storage errors in the manifest", async () => {
    const owner = await createUser();
    actAs(owner);
    const f = await uploadFile({ name: "lost.txt" });
    const row = await db.file.findUniqueOrThrow({ where: { id: f.id } });
    await removeObject(row.objectKey);
    const entries = unzip(await readBytes(await post({ fileIds: [f.id] })));
    expect(entries.map((e) => e.name)).toEqual(["manifest.txt"]);
    expect(entries[0].data.toString()).toContain("[EXCLUDED] lost.txt: Storage error");
  });

  it("leaves out password-protected files this browser has not unlocked", async () => {
    const owner = await createUser();
    const reader = await createUser();
    actAs(owner);
    const locked = await uploadFile({ name: "locked.txt", visibility: "PUBLIC", password: "pass1", content: "L" });
    const open = await uploadFile({ name: "open.txt", visibility: "PUBLIC", content: "O" });

    // The owner (manager) is never locked out.
    expect(unzip(await readBytes(await post({ fileIds: [locked.id] }))).map((e) => e.name)).toEqual(["locked.txt", "manifest.txt"]);

    actAs(reader);
    const onlyLocked = await post({ fileIds: [locked.id] });
    expect(onlyLocked.status).toBe(400);
    expect(await readJson(onlyLocked)).toEqual({ code: "BAD_REQUEST", message: "Selected files are password protected" });

    const mixed = unzip(await readBytes(await post({ fileIds: [locked.id, open.id] })));
    expect(mixed.map((e) => e.name)).toEqual(["open.txt", "manifest.txt"]);
    expect(mixed[1].data.toString()).not.toContain("locked.txt");

    expectOk(await unlockFile({ fileId: locked.id, password: "pass1" }));
    expect(unzip(await readBytes(await post({ fileIds: [locked.id] }))).map((e) => e.name)).toEqual(["locked.txt", "manifest.txt"]);
  });

  it("queues a BULK_ARCHIVE job above 50 files instead of streaming", async () => {
    const owner = await createUser();
    actAs(owner);
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) ids.push((await uploadFile({ name: `f${i}.txt`, content: `c${i}` })).id);
    await redis.del("job:queue");

    const res = await post({ fileIds: ids });
    expect(res.status).toBe(200);
    const body = await readJson<{ async: boolean; jobId: string; message: string }>(res);
    expect(body).toEqual({ async: true, jobId: expect.any(String), message: "Archive job queued. Please poll status." });
    const job = await db.job.findUniqueOrThrow({ where: { id: body.jobId } });
    expect(job).toMatchObject({ type: "BULK_ARCHIVE", status: "PENDING", payload: { fileIds: ids, userId: owner.id } });
    expect(await redis.lrange("job:queue", 0, -1)).toContain(job.id);
    expect(await auditCount("file.bulk_download")).toBeGreaterThan(0);
  });
});

describe("GET /api/jobs/[id]/download", () => {
  async function completedArchive(userId: string, content = "zip-bytes") {
    const job = await enqueueJob({ type: "BULK_ARCHIVE", payload: { fileIds: [], userId } });
    const { key } = buildObjectKey({ prefix: KeyPrefix.archive });
    await putObject(key, content);
    await completeJob(job.id, { success: true, archiveKey: key, downloadUrl: `/api/jobs/${job.id}/download` });
    return { job, key };
  }

  it("401s anonymous callers", async () => {
    actAsAnonymous();
    expect((await getJob("x")).status).toBe(401);
  });

  it("streams the archive to its requester", async () => {
    const user = await createUser();
    actAs(user);
    const { job } = await completedArchive(user.id, "PK-archive");
    const res = await getJob(job.id);
    expect(res.status).toBe(200);
    expect((await readBytes(res)).toString()).toBe("PK-archive");
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-length")).toBe("10");
    expect(res.headers.get("content-disposition")).toBe(
      `attachment; filename="archive-${job.createdAt.toISOString().slice(0, 10)}.zip"`,
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("lets SUPERADMIN download, hides it from other users (even ADMIN)", async () => {
    const user = await createUser();
    const other = await createUser();
    const admin = await createUser({ role: "ADMIN" });
    const sa = await createUser({ role: "SUPERADMIN" });
    const { job } = await completedArchive(user.id);
    actAs(other);
    expect((await getJob(job.id)).status).toBe(404);
    actAs(admin);
    expect((await getJob(job.id)).status).toBe(404);
    actAs(sa);
    expect((await getJob(job.id)).status).toBe(200);
  });

  it("404s for missing, unfinished, wrong-type, keyless and cleaned-up archives", async () => {
    const user = await createUser();
    actAs(user);
    expect((await getJob("missing")).status).toBe(404);

    const pending = await enqueueJob({ type: "BULK_ARCHIVE", payload: { userId: user.id } });
    expect((await getJob(pending.id)).status).toBe(404);

    const compression = await enqueueJob({ type: "COMPRESSION", payload: { userId: user.id } });
    await completeJob(compression.id, { archiveKey: "archives/x" });
    expect((await getJob(compression.id)).status).toBe(404);

    const keyless = await enqueueJob({ type: "BULK_ARCHIVE", payload: { userId: user.id } });
    await completeJob(keyless.id, { success: true });
    expect((await getJob(keyless.id)).status).toBe(404);

    const { job, key } = await completedArchive(user.id);
    await removeObject(key);
    expect((await getJob(job.id)).status).toBe(404);
  });
});
