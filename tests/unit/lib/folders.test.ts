import { describe, expect, it } from "vitest";
import type { Role } from "@prisma/client";
import { ancestorPaths, folderName, parentPath, rankOf } from "@/lib/folders";

describe("lib/folders pure helpers", () => {
  it.each([
    ["GUEST", 1],
    ["VIEWER", 2],
    ["EDITOR", 3],
    ["ADMIN", 4],
    ["SUPERADMIN", 5],
  ] as [Role, number][])("rankOf(%s) → %i", (role, rank) => {
    expect(rankOf(role)).toBe(rank);
  });

  it.each([
    ["/", []],
    ["", []],
    ["/a", ["/a"]],
    ["/a/b/c", ["/a", "/a/b", "/a/b/c"]],
    ["/a//b/", ["/a", "/a/b"]],
    ["/日本/📁", ["/日本", "/日本/📁"]],
  ])("ancestorPaths(%j) → %j", (path, expected) => {
    expect(ancestorPaths(path)).toEqual(expected);
  });

  it("ancestorPaths handles the maximum depth", () => {
    const path = "/" + Array.from({ length: 32 }, (_, i) => `d${i}`).join("/");
    const out = ancestorPaths(path);
    expect(out).toHaveLength(32);
    expect(out.at(-1)).toBe(path);
  });

  it.each([
    ["/", "/"],
    ["", "/"],
    ["/a", "a"],
    ["/a/b/c", "c"],
    ["/a/b/", "b"],
    ["/Résumé files", "Résumé files"],
  ])("folderName(%j) → %j", (path, expected) => {
    expect(folderName(path)).toBe(expected);
  });

  it.each([
    ["/", "/"],
    ["", "/"],
    ["/a", "/"],
    ["/a/b", "/a"],
    ["/a/b/c/", "/a/b"],
    ["//a//b", "/a"],
  ])("parentPath(%j) → %j", (path, expected) => {
    expect(parentPath(path)).toBe(expected);
  });
});
