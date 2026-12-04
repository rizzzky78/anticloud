import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { hashStream, sha256OfStream } from "@/lib/checksum";
import { findDuplicates, listOwnDuplicateGroups } from "@/lib/duplicates";
import { db } from "@/lib/db";
import { buildObjectKey, getObjectStream, putObject } from "@/lib/storage";
import { actAs, createUser, uploadFile } from "../../../helpers";
import { grantFile, readObject, sha256 } from "../../../helpers/files-core";

describe("lib/checksum", () => {
  it("hashes a stream in one pass while it flows into storage", async () => {
    const content = Buffer.alloc(300_000, 7);
    content.write("HEADER", 0);
    const hashing = hashStream(Readable.from([content.subarray(0, 1000), content.subarray(1000)]), 16);
    expect(() => hashing.digest()).toThrow(/not finalized/);

    const { key } = buildObjectKey();
    await putObject(key, hashing.stream, content.length);

    expect(hashing.digest()).toBe(sha256(content));
    expect(hashing.bytes()).toBe(content.length);
    expect(hashing.head()).toEqual(content.subarray(0, 16));
    expect(await readObject(key)).toEqual(content);
  });

  it("collects the head across small chunks", async () => {
    const hashing = hashStream(Readable.from([Buffer.from("ab"), Buffer.from("cd"), Buffer.from("ef")]), 5);
    for await (const _ of hashing.stream) void _;
    expect(hashing.head().toString()).toBe("abcde");
    expect(hashing.digest()).toBe(sha256("abcdef"));
  });

  it("propagates a source error into the hashing stream", async () => {
    const source = new Readable({
      read() {
        this.destroy(new Error("client aborted"));
      },
    });
    const hashing = hashStream(source);
    await expect(
      (async () => {
        for await (const _ of hashing.stream) void _;
      })(),
    ).rejects.toThrow();
  });

  it("sha256OfStream hashes a stored object", async () => {
    const { key } = buildObjectKey();
    await putObject(key, "backfill me");
    expect(await sha256OfStream(await getObjectStream(key))).toEqual({
      sha256: sha256("backfill me"),
      bytes: 11,
    });
  });
});

describe("lib/duplicates", () => {
  it("finds readable identical files only, excluding the given id, oldest first", async () => {
    const owner = await createUser({ name: "Dup Owner" });
    const stranger = await createUser();
    const content = `same bytes ${Math.random()}`;
    actAs(owner);
    const first = await uploadFile({ name: "first.txt", content, folderPath: "/a" });
    const second = await uploadFile({ name: "second.txt", content });
    const other = await uploadFile({ name: "other.txt" });
    expect(first.sha256).toBe(sha256(content));

    const owned = await findDuplicates({ id: owner.id, role: "VIEWER" }, first.sha256, second.id);
    expect(owned).toEqual([{ id: first.id, displayName: "first.txt", folderPath: "/a", ownerName: "Dup Owner" }]);
    expect((await findDuplicates({ id: owner.id, role: "VIEWER" }, first.sha256)).map((d) => d.id)).toEqual([
      first.id,
      second.id,
    ]);
    expect(await findDuplicates({ id: owner.id, role: "VIEWER" }, first.sha256, undefined, 1)).toHaveLength(1);
    expect((await findDuplicates({ id: owner.id, role: "VIEWER" }, other.sha256, other.id))).toEqual([]);

    // Private files never leak to someone who cannot read them…
    expect(await findDuplicates({ id: stranger.id, role: "VIEWER" }, first.sha256)).toEqual([]);
    // …until a grant or public visibility makes them readable.
    await grantFile(second.id, stranger.id, "VIEWER");
    expect((await findDuplicates({ id: stranger.id, role: "VIEWER" }, first.sha256)).map((d) => d.id)).toEqual([
      second.id,
    ]);
    // Superadmins see everything; soft-deleted copies are never reported.
    await db.file.update({ where: { id: first.id }, data: { deletedAt: new Date() } });
    expect((await findDuplicates({ id: stranger.id, role: "SUPERADMIN" }, first.sha256)).map((d) => d.id)).toEqual([
      second.id,
    ]);
  });

  it("groups an owner's own duplicates, most wasteful first", async () => {
    const owner = await createUser();
    const other = await createUser();
    actAs(owner);
    const small = "s".repeat(10);
    const big = "B".repeat(100);
    const s1 = await uploadFile({ name: "s1", content: small });
    const s2 = await uploadFile({ name: "s2", content: small });
    const s3 = await uploadFile({ name: "s3", content: small });
    const b1 = await uploadFile({ name: "b1", content: big, folderPath: "/big" });
    const b2 = await uploadFile({ name: "b2", content: big });
    await uploadFile({ name: "unique", content: "u" });
    const trashed = await uploadFile({ name: "trashed", content: big });
    await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
    actAs(other);
    await uploadFile({ name: "foreign", content: big });

    const groups = await listOwnDuplicateGroups(owner.id);
    expect(groups).toEqual([
      {
        sha256: sha256(big),
        size: "100",
        wasted: "100",
        files: [
          { id: b1.id, displayName: "b1", folderPath: "/big" },
          { id: b2.id, displayName: "b2", folderPath: "/" },
        ],
      },
      {
        sha256: sha256(small),
        size: "10",
        wasted: "20",
        files: [s1, s2, s3].map((f, i) => ({ id: f.id, displayName: `s${i + 1}`, folderPath: "/" })),
      },
    ]);
    expect(await listOwnDuplicateGroups(owner.id, 1)).toHaveLength(1);
    expect(await listOwnDuplicateGroups(other.id)).toEqual([]);
  });
});
