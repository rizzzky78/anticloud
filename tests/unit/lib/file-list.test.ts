import { describe, expect, it } from "vitest";
import { getImmediateSubfolders } from "@/lib/file-list";

describe("lib/file-list getImmediateSubfolders", () => {
  const paths = ["/", "/docs", "/docs/2024", "/docs/2024/q1", "/docs/2025", "/media", "/media/photos/raw", "/docsets"];

  it.each([
    ["/", ["/docs", "/media", "/docsets"]],
    ["/docs", ["/docs/2024", "/docs/2025"]],
    ["/docs/", ["/docs/2024", "/docs/2025"]],
    ["/docs/2024", ["/docs/2024/q1"]],
    ["/media", ["/media/photos"]], // implied by a deeper path
    ["/docs/2024/q1", []],
    ["/missing", []],
  ])("lists the immediate children of %j", (current, expected) => {
    expect(getImmediateSubfolders(current, paths).sort()).toEqual([...expected].sort());
  });

  it("does not confuse a sibling sharing the prefix with a child", () => {
    expect(getImmediateSubfolders("/docs", ["/docsets/a"])).toEqual([]);
  });

  it("de-duplicates children reached through several descendants", () => {
    expect(getImmediateSubfolders("/a", ["/a/b/c", "/a/b/d", "/a/b"])).toEqual(["/a/b"]);
  });

  it("returns an empty list for no paths", () => {
    expect(getImmediateSubfolders("/", [])).toEqual([]);
  });

  it("ignores empty segments from double slashes", () => {
    expect(getImmediateSubfolders("/a", ["/a//b"])).toEqual([]);
  });

  it("keeps unicode names", () => {
    expect(getImmediateSubfolders("/", ["/日本/📁"])).toEqual(["/日本"]);
  });
});
