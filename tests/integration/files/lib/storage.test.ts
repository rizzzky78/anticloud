import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  BUCKET,
  KeyPrefix,
  buildObjectKey,
  ensureBucket,
  getObjectStream,
  getPartialObjectStream,
  listObjects,
  presignedGetUrl,
  putObject,
  putObjectCompensated,
  removeObject,
  removeObjects,
  statObject,
  storage,
} from "@/lib/storage";
import { objectExists, readObject } from "../../../helpers/files-core";

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}

describe("lib/storage", () => {
  it("builds dated, prefix-scoped keys and keeps a supplied id", () => {
    const d = new Date(Date.UTC(2024, 0, 5));
    expect(buildObjectKey({ id: "abc", prefix: KeyPrefix.thumbnail, date: d })).toEqual({
      key: "thumbs/2024/01/05/abc",
      id: "abc",
    });
    const generated = buildObjectKey();
    expect(generated.key).toMatch(/^files\/\d{4}\/\d{2}\/\d{2}\/[0-9a-f-]{36}$/);
    expect(generated.key.endsWith(generated.id)).toBe(true);
    expect(buildObjectKey().id).not.toBe(generated.id);
  });

  it("ensureBucket is idempotent on an existing bucket", async () => {
    await ensureBucket();
    await ensureBucket();
    expect(await storage.bucketExists(BUCKET)).toBe(true);
  });

  it("puts, stats, reads, ranges and removes an object", async () => {
    const { key } = buildObjectKey();
    const body = Buffer.from("0123456789abcdef");
    await putObject(key, body, body.length, { "Content-Type": "text/plain" });

    const stat = await statObject(key);
    expect(stat.size).toBe(16);
    expect(stat.metaData["content-type"]).toBe("text/plain");
    expect(await streamToBuffer(await getObjectStream(key))).toEqual(body);
    expect((await streamToBuffer(await getPartialObjectStream(key, 4, 3))).toString()).toBe("456");
    // Omitted length reads to the end.
    expect((await streamToBuffer(await getPartialObjectStream(key, 12))).toString()).toBe("cdef");

    const url = await presignedGetUrl(key, 60);
    expect(url).toContain(BUCKET);
    expect(url).toContain("X-Amz-Expires=60");

    await removeObject(key);
    expect(await objectExists(key)).toBe(false);
  });

  it("putObjectCompensated keeps the object when the callback succeeds", async () => {
    const { key } = buildObjectKey();
    let ran = false;
    await putObjectCompensated(key, "payload", 7, undefined, async () => {
      ran = true;
    });
    expect(ran).toBe(true);
    expect((await readObject(key)).toString()).toBe("payload");
  });

  it("putObjectCompensated removes the object and rethrows when the callback fails", async () => {
    const { key } = buildObjectKey();
    const boom = new Error("db write failed");
    await expect(
      putObjectCompensated(key, Buffer.from("orphan"), 6, undefined, async () => {
        expect(await objectExists(key)).toBe(true);
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(await objectExists(key)).toBe(false);
  });

  it("lists objects recursively under a prefix", async () => {
    const a = buildObjectKey({ prefix: KeyPrefix.archive });
    const b = buildObjectKey({ prefix: KeyPrefix.archive });
    await putObject(a.key, "a");
    await putObject(b.key, "bb");

    const listed: { name: string; size: number; lastModified: Date }[] = [];
    for await (const o of listObjects(`${KeyPrefix.archive}/`)) listed.push(o);
    const names = listed.map((o) => o.name);
    expect(names).toEqual(expect.arrayContaining([a.key, b.key]));
    expect(listed.find((o) => o.name === b.key)?.size).toBe(2);
    expect(listed.every((o) => o.lastModified instanceof Date)).toBe(true);

    await removeObjects([a.key, b.key, "files/never/existed"]);
    expect(await objectExists(a.key)).toBe(false);
    expect(await objectExists(b.key)).toBe(false);
  });

  it("removeObjects with no keys is a no-op", async () => {
    await expect(removeObjects([])).resolves.toBeUndefined();
  });

  it("getObjectStream rejects for a missing key", async () => {
    await expect(getObjectStream("files/missing/object")).rejects.toThrow();
  });
});
