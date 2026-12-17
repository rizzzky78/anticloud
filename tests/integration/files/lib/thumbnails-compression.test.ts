import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { generateThumbnail, queueThumbnail, supportsThumbnail } from "@/lib/thumbnails";
import { compressFile, isAlreadyCompressed } from "@/lib/compression";
import { buildObjectKey, putObject, KeyPrefix } from "@/lib/storage";
import { actAs, createUser, uploadFile } from "../../../helpers";
import { fileRow, makePng, objectExists, readObject } from "../../../helpers/files-core";

describe("lib/thumbnails", () => {
  it("supportsThumbnail accepts renderable types under their size caps only", () => {
    expect(supportsThumbnail("image/png", 10)).toBe(true);
    expect(supportsThumbnail("IMAGE/JPEG; q=1", BigInt(10))).toBe(true);
    expect(supportsThumbnail("image/svg+xml", 10)).toBe(true);
    expect(supportsThumbnail("application/pdf", 10)).toBe(true);
    expect(supportsThumbnail("application/zip", 10)).toBe(false);
    expect(supportsThumbnail("image/png", 80 * 1024 * 1024)).toBe(true);
    expect(supportsThumbnail("image/png", 80 * 1024 * 1024 + 1)).toBe(false);
  });

  it("uploading an image queues a THUMBNAIL job; other types do not", async () => {
    const owner = await createUser();
    actAs(owner);
    const png = await uploadFile({ name: "pic.png", content: await makePng(), mimeType: "image/png" });
    await uploadFile({ name: "bundle.zip", mimeType: "application/zip" });
    const jobs = await db.job.findMany({ where: { type: "THUMBNAIL" } });
    expect(jobs.map((j) => j.payload)).toContainEqual({ fileId: png.id });
    expect(jobs.filter((j) => (j.payload as { fileId: string }).fileId !== png.id)).toHaveLength(0);
    expect(jobs[0]).toMatchObject({ status: "PENDING", maxAttempts: 2 });

    const before = await db.job.count();
    await queueThumbnail({ id: "x", mimeType: "application/zip", size: BigInt(1), displayName: "x.zip" });
    expect(await db.job.count()).toBe(before);
  });

  it("generateThumbnail renders a ≤320px WebP, stores it and attaches it", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "big.png", content: await makePng(1280, 640), mimeType: "image/png" });

    const { thumbnailKey } = await generateThumbnail(id);
    expect(thumbnailKey).toMatch(/^thumbs\//);
    expect((await fileRow(id)).thumbnailKey).toBe(thumbnailKey);

    const { default: sharp } = await import("sharp");
    const meta = await sharp(await readObject(thumbnailKey!)).metadata();
    expect(meta).toMatchObject({ format: "webp", width: 320, height: 160 });

    // Regenerating replaces (and removes) the previous thumbnail object.
    const again = await generateThumbnail(id);
    expect(again.thumbnailKey).not.toBe(thumbnailKey);
    expect(await objectExists(thumbnailKey!)).toBe(false);
    expect(await objectExists(again.thumbnailKey!)).toBe(true);
  });

  it("returns null for missing or trashed files and drops stale thumbnails of unsupported types", async () => {
    const owner = await createUser();
    actAs(owner);
    expect(await generateThumbnail("missing")).toEqual({ thumbnailKey: null });

    const trashed = await uploadFile({ name: "t.png", content: await makePng(), mimeType: "image/png" });
    await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    expect(await generateThumbnail(trashed.id)).toEqual({ thumbnailKey: null });

    const doc = await uploadFile({ name: "doc.zip", mimeType: "application/zip" });
    const { key: stale } = buildObjectKey({ prefix: KeyPrefix.thumbnail });
    await putObject(stale, "stale");
    await db.file.update({ where: { id: doc.id }, data: { thumbnailKey: stale } });
    expect(await generateThumbnail(doc.id)).toEqual({ thumbnailKey: null });
    expect((await fileRow(doc.id)).thumbnailKey).toBeNull();
    expect(await objectExists(stale)).toBe(false);
  });

  it("fails on undecodable image bytes (the job layer retries)", async () => {
    const owner = await createUser();
    actAs(owner);
    // Uploaded as text (sniffing would reject a fake PNG), then relabelled.
    const { id } = await uploadFile({ name: "broken.png", content: "not really a png", mimeType: "text/plain" });
    await db.file.update({ where: { id }, data: { mimeType: "image/png" } });
    await expect(generateThumbnail(id)).rejects.toThrow();
    expect((await fileRow(id)).thumbnailKey).toBeNull();
  });
});

describe("lib/compression", () => {
  it("isAlreadyCompressed recognises archives, compressed images and lossy media", () => {
    for (const t of ["application/zip", "image/jpeg", "video/mp4", "audio/mpeg", "APPLICATION/GZIP; x=1"]) {
      expect(isAlreadyCompressed(t)).toBe(true);
    }
    for (const t of ["text/plain", "audio/wav", "audio/x-wav", "application/pdf", "image/bmp"]) {
      expect(isAlreadyCompressed(t)).toBe(false);
    }
  });

  it("compressFile gzips the content into a read-only derived file owned by the same user", async () => {
    const owner = await createUser();
    actAs(owner);
    const text = "compress me ".repeat(2000);
    const { id } = await uploadFile({ name: "log.txt", content: text, folderPath: "/logs", visibility: "PUBLIC", password: "pass1" });
    const original = await fileRow(id);

    const { derivedFileId } = await compressFile("job-1", id);
    const derived = await fileRow(derivedFileId);
    expect(derived).toMatchObject({
      ownerId: owner.id,
      displayName: "log.txt.gz",
      folderPath: "/logs",
      mimeType: "application/gzip",
      visibility: "PUBLIC",
      accessPasswordHash: original.accessPasswordHash,
      isReadOnly: true,
      derivedFromId: id,
    });
    expect(derived.objectKey).toMatch(/^derived\//);
    const stored = await readObject(derived.objectKey);
    expect(BigInt(stored.length)).toBe(derived.size);
    expect(derived.size < original.size).toBe(true);
    expect(gunzipSync(stored).toString()).toBe(text);
  });

  it("compressFile refuses missing files and already-compressed types", async () => {
    await expect(compressFile("j", "missing")).rejects.toThrow("Original file not found");
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "a.zip", mimeType: "application/zip" });
    await expect(compressFile("j", id)).rejects.toThrow("File type is already compressed");
    expect(await db.file.count({ where: { derivedFromId: id } })).toBe(0);
  });
});
