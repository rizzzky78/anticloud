import { describe, expect, it } from "vitest";
import { buildObjectKey, KeyPrefix } from "@/lib/storage";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("lib/storage buildObjectKey", () => {
  it("lays keys out as <prefix>/<yyyy>/<mm>/<dd>/<id> in UTC", () => {
    expect(buildObjectKey({ id: "abc", prefix: KeyPrefix.thumbnail, date: new Date("2026-03-05T23:59:59.000Z") })).toEqual({
      key: "thumbs/2026/03/05/abc",
      id: "abc",
    });
  });

  it("uses UTC, not local time, at day boundaries", () => {
    expect(buildObjectKey({ id: "x", date: new Date("2025-12-31T23:30:00-05:00") }).key).toBe("files/2026/01/01/x");
  });

  it("defaults to the files prefix, a fresh UUID and now", () => {
    const before = new Date();
    const { key, id } = buildObjectKey();
    expect(id).toMatch(UUID);
    const [prefix, yyyy, mm, dd, tail] = key.split("/");
    expect(prefix).toBe("files");
    expect(tail).toBe(id);
    expect(Number(yyyy)).toBe(before.getUTCFullYear());
    expect(mm).toMatch(/^\d{2}$/);
    expect(dd).toMatch(/^\d{2}$/);
  });

  it("generates a unique id per call", () => {
    const ids = new Set(Array.from({ length: 100 }, () => buildObjectKey().id));
    expect(ids.size).toBe(100);
  });

  it.each(Object.entries(KeyPrefix))("supports the %s prefix (%s)", (_name, prefix) => {
    expect(buildObjectKey({ id: "i", prefix, date: new Date("2026-01-02T00:00:00Z") }).key).toBe(`${prefix}/2026/01/02/i`);
  });

  it("exposes the expected prefixes", () => {
    expect(KeyPrefix).toEqual({
      file: "files",
      derived: "derived",
      archive: "archives",
      thumbnail: "thumbs",
      avatar: "avatars",
    });
  });
});
