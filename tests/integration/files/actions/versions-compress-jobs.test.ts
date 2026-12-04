import { describe, expect, it } from "vitest";
import { deleteVersion, getFileVersions, restoreVersion } from "@/actions/versions";
import { getFileIntegrity } from "@/actions/duplicates";
import { compress, promoteDerivative } from "@/actions/compress";
import { getJob, retryDeadJob } from "@/actions/jobs";
import { PUT as replace } from "@/app/api/files/[id]/replace/route";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { compressFile } from "@/lib/compression";
import { completeJob, enqueueJob, failJob } from "@/lib/jobs";
import { buildObjectKey, putObject, KeyPrefix } from "@/lib/storage";
import { actAs, actAsAnonymous, callRoute, createUser, expectErr, expectOk, uploadFile } from "../../../helpers";
import { auditCount, fileRow, grantFile, objectExists, readObject, sha256 } from "../../../helpers/files-core";

async function replaceContent(id: string, text: string) {
  const res = await callRoute(replace, {
    method: "PUT",
    path: `/api/files/${id}/replace`,
    params: { id },
    body: Buffer.from(text),
    headers: { "content-length": String(Buffer.byteLength(text)), "content-type": "text/plain" },
  });
  expect(res.status).toBe(200);
}

describe("actions/versions", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    expectErr(await getFileVersions({ fileId: "x" }), "UNAUTHORIZED");
    expectErr(await restoreVersion({ versionId: "x" }), "UNAUTHORIZED");
    expectErr(await deleteVersion({ versionId: "x" }), "UNAUTHORIZED");
  });

  it("lists history for readers; strangers are FORBIDDEN", async () => {
    const owner = await createUser();
    const viewer = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "one" });
    await replaceContent(id, "two");
    await replaceContent(id, "three");
    await grantFile(id, viewer.id, "VIEWER");

    actAs(viewer);
    const history = expectOk(await getFileVersions({ fileId: id }));
    expect(history.map((v) => v.version)).toEqual([2, 1]);
    expect(history[1]).toMatchObject({ size: "3", mimeType: "text/plain", uploadedBy: { id: owner.id } });
    actAs(stranger);
    expectErr(await getFileVersions({ fileId: id }), "FORBIDDEN");
    expectErr(await getFileVersions({ fileId: "" }), "BAD_REQUEST");
    expectErr(await getFileVersions({ fileId: "missing" }), "NOT_FOUND");
  });

  it("EDITORs restore a version (owner notified, audited); VIEWERs cannot", async () => {
    const owner = await createUser();
    const editor = await createUser({ name: "Rita Restorer" });
    const viewer = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "plan.txt", content: "original" });
    await replaceContent(id, "changed");
    await grantFile(id, editor.id, "EDITOR");
    await grantFile(id, viewer.id, "VIEWER");
    const [v1] = await db.fileVersion.findMany({ where: { fileId: id } });

    actAs(viewer);
    expectErr(await restoreVersion({ versionId: v1.id }), "FORBIDDEN");
    actAs(editor);
    expect(expectOk(await restoreVersion({ versionId: v1.id }))).toEqual({ fileId: id, restoredVersion: 1 });
    const row = await fileRow(id);
    expect(row).toMatchObject({ version: 3, sha256: sha256("original") });
    expect((await readObject(row.objectKey)).toString()).toBe("original");
    expect(await db.notification.findFirstOrThrow({ where: { userId: owner.id } })).toMatchObject({
      type: "FILE_UPDATE",
      message: 'Rita Restorer restored version 1 of "plan.txt".',
    });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.version_restore", targetId: id } });
    expect(audit.metadata).toEqual({ restoredVersion: 1 });
    expectErr(await restoreVersion({ versionId: v1.id }), "NOT_FOUND", "Version not found");
  });

  it("deleting a version needs manage access and honours read-only", async () => {
    const owner = await createUser();
    const editor = await createUser();
    const sa = await createUser({ role: "SUPERADMIN" });
    actAs(owner);
    const { id } = await uploadFile({ content: "a" });
    await replaceContent(id, "b");
    await replaceContent(id, "c");
    await grantFile(id, editor.id, "EDITOR");
    const versions = await db.fileVersion.findMany({ where: { fileId: id }, orderBy: { version: "asc" } });

    actAs(editor);
    expectErr(await deleteVersion({ versionId: versions[0].id }), "FORBIDDEN");
    actAs(owner);
    expect(expectOk(await deleteVersion({ versionId: versions[0].id }))).toEqual({ fileId: id, version: 1 });
    expect(await objectExists(versions[0].objectKey)).toBe(false);
    expect(await auditCount("file.version_delete", id)).toBe(1);

    await db.file.update({ where: { id }, data: { isReadOnly: true } });
    expectErr(await deleteVersion({ versionId: versions[1].id }), "READ_ONLY");
    expectErr(await restoreVersion({ versionId: versions[1].id }), "READ_ONLY");
    actAs(sa);
    expectOk(await deleteVersion({ versionId: versions[1].id }));
  });

  it("versions of trashed files cannot be restored", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "a" });
    await replaceContent(id, "b");
    const [v] = await db.fileVersion.findMany({ where: { fileId: id } });
    await db.file.update({ where: { id }, data: { deletedAt: new Date() } });
    expectErr(await restoreVersion({ versionId: v.id }), "NOT_FOUND", "File not found");
  });
});

describe("actions/duplicates", () => {
  it("returns the checksum and readable duplicates of a readable file", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const content = `integrity ${Math.random()}`;
    const a = await uploadFile({ name: "a.txt", content });
    const b = await uploadFile({ name: "b.txt", content, visibility: "PUBLIC" });

    const mine = expectOk(await getFileIntegrity({ fileId: a.id }));
    expect(mine.sha256).toBe(sha256(content));
    expect(mine.duplicates.map((d) => d.id)).toEqual([b.id]);

    actAs(stranger);
    // b is public: readable, but its private twin is not reported.
    expect(expectOk(await getFileIntegrity({ fileId: b.id })).duplicates).toEqual([]);
    expectErr(await getFileIntegrity({ fileId: a.id }), "FORBIDDEN");
    expectErr(await getFileIntegrity({ fileId: "missing" }), "NOT_FOUND");
    actAsAnonymous();
    expectErr(await getFileIntegrity({ fileId: b.id }), "UNAUTHORIZED");
  });

  it("reports a null checksum for files without one", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile();
    await db.file.update({ where: { id }, data: { sha256: null } });
    expect(expectOk(await getFileIntegrity({ fileId: id }))).toEqual({ sha256: null, duplicates: [] });
  });
});

describe("actions/compress", () => {
  it("queues a COMPRESSION job for managers of compressible files", async () => {
    const owner = await createUser();
    const editor = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "log.txt", content: "x".repeat(500) });
    await redis.del("job:queue");

    const { jobId } = expectOk(await compress({ fileId: id }));
    expect(await db.job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
      type: "COMPRESSION",
      status: "PENDING",
      maxAttempts: 3,
      payload: { fileId: id, userId: owner.id },
    });
    expect(await redis.lrange("job:queue", 0, -1)).toEqual([jobId]);
    expect(await auditCount("file.compress", id)).toBe(1);

    await grantFile(id, editor.id, "EDITOR");
    actAs(editor);
    expectErr(await compress({ fileId: id }), "FORBIDDEN");
    actAsAnonymous();
    expectErr(await compress({ fileId: id }), "UNAUTHORIZED");
  });

  it("refuses already-compressed types and missing files", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "a.zip", mimeType: "application/zip" });
    expectErr(await compress({ fileId: id }), "BAD_REQUEST", "This file type is already compressed");
    expectErr(await compress({ fileId: "missing" }), "NOT_FOUND");
    expectErr(await compress({}), "BAD_REQUEST");
  });

  it("promoteDerivative swaps the binaries between original and derivative", async () => {
    const owner = await createUser();
    actAs(owner);
    const text = "promote ".repeat(300);
    const { id } = await uploadFile({ name: "big.txt", content: text });
    const { key: thumb } = buildObjectKey({ prefix: KeyPrefix.thumbnail });
    await putObject(thumb, "t");
    await db.file.update({ where: { id }, data: { thumbnailKey: thumb } });
    const original = await fileRow(id);
    const { derivedFileId } = await compressFile("job", id);
    const derived = await fileRow(derivedFileId);

    expect(expectOk(await promoteDerivative({ derivativeId: derivedFileId }))).toEqual({ fileId: id });
    expect(await fileRow(id)).toMatchObject({
      objectKey: derived.objectKey,
      mimeType: "application/gzip",
      size: derived.size,
      thumbnailKey: null,
      displayName: "big.txt",
    });
    expect(await fileRow(derivedFileId)).toMatchObject({
      objectKey: original.objectKey,
      mimeType: "text/plain",
      size: original.size,
      displayName: "big.txt (Original)",
    });
    expect(await objectExists(thumb)).toBe(false);
    expect(await auditCount("file.promote_derivative", id)).toBe(1);
  });

  it("promoteDerivative rejects non-derivatives and non-managers", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ content: "y".repeat(400) });
    expectErr(await promoteDerivative({ derivativeId: id }), "NOT_FOUND", "Derivative file not found");
    expectErr(await promoteDerivative({ derivativeId: "missing" }), "NOT_FOUND");
    const { derivedFileId } = await compressFile("job", id);
    actAs(stranger);
    expectErr(await promoteDerivative({ derivativeId: derivedFileId }), "FORBIDDEN");
    actAsAnonymous();
    expectErr(await promoteDerivative({ derivativeId: derivedFileId }), "UNAUTHORIZED");
  });
});

describe("actions/jobs", () => {
  it("lets the requester read their job, hiding raw errors and archive keys", async () => {
    const user = await createUser();
    actAs(user);
    const job = await enqueueJob({ type: "BULK_ARCHIVE", payload: { fileIds: [], userId: user.id } });
    await completeJob(job.id, { success: true, archiveKey: "archives/secret", downloadUrl: "/dl" });
    const view = expectOk(await getJob({ jobId: job.id }));
    expect(view).toMatchObject({ id: job.id, type: "BULK_ARCHIVE", status: "COMPLETED", attempts: 0, maxAttempts: 3, error: null });
    expect(view.result).toEqual({ success: true, downloadUrl: "/dl" });
    expect(view.completedAt).toEqual(expect.any(String));

    const failing = await enqueueJob({ type: "BULK_ARCHIVE", payload: { userId: user.id }, maxAttempts: 1 });
    await failJob(failing.id, "minio: connection refused at 10.0.0.5");
    expect(expectOk(await getJob({ jobId: failing.id }))).toMatchObject({
      status: "DEAD_LETTER",
      error: "The job failed. Please try again.",
    });
  });

  it("admins see raw errors; strangers are FORBIDDEN unless they manage the compressed file", async () => {
    const owner = await createUser();
    const manager = await createUser();
    const stranger = await createUser();
    const admin = await createUser({ role: "ADMIN" });
    actAs(owner);
    const { id } = await uploadFile();
    await grantFile(id, manager.id, "ADMIN");
    const comp = await enqueueJob({ type: "COMPRESSION", payload: { fileId: id, userId: owner.id }, maxAttempts: 1 });
    await failJob(comp.id, "raw internal error");
    const archive = await enqueueJob({ type: "BULK_ARCHIVE", payload: { userId: owner.id } });

    actAs(admin);
    expect(expectOk(await getJob({ jobId: comp.id })).error).toBe("raw internal error");
    actAs(manager);
    expect(expectOk(await getJob({ jobId: comp.id })).error).toBe("The job failed. Please try again.");
    expectErr(await getJob({ jobId: archive.id }), "FORBIDDEN", "Access denied to this job");
    actAs(stranger);
    expectErr(await getJob({ jobId: comp.id }), "FORBIDDEN", "Access denied to this job");
    expectErr(await getJob({ jobId: "missing" }), "NOT_FOUND");
    expectErr(await getJob({}), "BAD_REQUEST");
    actAsAnonymous();
    expectErr(await getJob({ jobId: comp.id }), "UNAUTHORIZED");
  });

  it("retryDeadJob is SUPERADMIN-only and only for failed/dead jobs", async () => {
    const user = await createUser({ role: "ADMIN" });
    const sa = await createUser({ role: "SUPERADMIN" });
    const dead = await enqueueJob({ type: "THUMBNAIL", payload: {}, maxAttempts: 1 });
    await failJob(dead.id, "boom");
    const pending = await enqueueJob({ type: "THUMBNAIL", payload: {} });
    await redis.del("job:queue");

    actAs(user);
    expectErr(await retryDeadJob({ jobId: dead.id }), "FORBIDDEN");
    actAs(sa);
    expectErr(await retryDeadJob({ jobId: "missing" }), "NOT_FOUND");
    expectErr(await retryDeadJob({ jobId: pending.id }), "BAD_REQUEST", "Only failed or dead-lettered jobs can be retried");
    expect(expectOk(await retryDeadJob({ jobId: dead.id }))).toEqual({ jobId: dead.id });
    expect(await db.job.findUniqueOrThrow({ where: { id: dead.id } })).toMatchObject({ status: "PENDING", attempts: 0, error: null });
    expect(await redis.lrange("job:queue", 0, -1)).toEqual([dead.id]);
    expect(await auditCount("job.retry", dead.id)).toBe(1);
    actAsAnonymous();
    expectErr(await retryDeadJob({ jobId: dead.id }), "UNAUTHORIZED");
  });
});
