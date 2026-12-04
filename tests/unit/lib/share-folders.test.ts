import { describe, expect, it, vi, afterEach } from "vitest";
import { folderLinkFileWhere, MAX_DIR_FILES, MAX_ZIP_FILES, relativeDir, resolveLinkDir } from "@/lib/share-folders";

describe("lib/share-folders pure helpers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps listings and archives", () => {
    expect(MAX_DIR_FILES).toBe(500);
    expect(MAX_ZIP_FILES).toBe(5000);
  });

  describe("resolveLinkDir", () => {
    it.each([
      ["/share", null, "/share"],
      ["/share", undefined, "/share"],
      ["/share", "", "/share"],
      ["/share", "a", "/share/a"],
      ["/share", "a/b", "/share/a/b"],
      ["/share", "/a//b/", "/share/a/b"],
      ["/share", ".", "/share"],
      ["/share", "a/./b", "/share/a/b"],
      ["/share", "a\\b", "/share/a/b"],
      ["/share", "日本/📁", "/share/日本/📁"],
    ])("resolveLinkDir(%j, %j) → %j", (root, dir, expected) => {
      expect(resolveLinkDir(root, dir)).toBe(expected);
    });

    it.each([
      ["/share", ".."],
      ["/share", "../other"],
      ["/share", "a/../../other"],
      ["/share", "..\\other"],
      ["/share", "x".repeat(129)],
      ["/share", Array.from({ length: 32 }, () => "d").join("/")], // 33 levels with the root
    ])("rejects escaping or invalid dir (%j, %j)", (root, dir) => {
      expect(resolveLinkDir(root, dir)).toBeNull();
    });

    // Folder links always target a Folder row and the root "/" can never be
    // one (actions/folders.ts refuses it), so this branch is unreachable.
    it("a link rooted at / cannot descend (root is never a shareable folder)", () => {
      expect(resolveLinkDir("/", "")).toBe("/");
      expect(resolveLinkDir("/", "a")).toBeNull();
    });

    it("does not treat a sibling sharing the prefix as inside the root", () => {
      // `/share` + `/../share-private` is rejected for `..`; a normalized
      // sibling can never be produced, and a prefix-only match is not enough.
      expect(resolveLinkDir("/share", "../share-private")).toBeNull();
    });
  });

  describe("relativeDir", () => {
    it.each([
      ["/share", "/share", ""],
      ["/share", "/share/a", "a"],
      ["/share", "/share/a/b", "a/b"],
      ["/", "/", ""],
    ])("relativeDir(%j, %j) → %j", (root, abs, expected) => {
      expect(relativeDir(root, abs)).toBe(expected);
    });

    it("round-trips with resolveLinkDir", () => {
      for (const dir of ["", "a", "a/b/c", "日本"]) {
        expect(relativeDir("/share", resolveLinkDir("/share", dir)!)).toBe(dir);
      }
    });
  });

  describe("folderLinkFileWhere", () => {
    it("matches exactly one folder and excludes gated or dead files", () => {
      vi.useFakeTimers();
      const now = new Date("2026-01-01T00:00:00.000Z");
      vi.setSystemTime(now);
      expect(folderLinkFileWhere("/share", false)).toEqual({
        folderPath: "/share",
        deletedAt: null,
        isMentionRestricted: false,
        accessPasswordHash: null,
        AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
      });
    });

    it("matches the folder and its whole subtree with a trailing-slash prefix", () => {
      const where = folderLinkFileWhere("/share", true);
      expect(where.OR).toEqual([{ folderPath: "/share" }, { folderPath: { startsWith: "/share/" } }]);
      expect(where).not.toHaveProperty("folderPath");
      expect(where).toMatchObject({ deletedAt: null, isMentionRestricted: false, accessPasswordHash: null });
    });
  });
});
