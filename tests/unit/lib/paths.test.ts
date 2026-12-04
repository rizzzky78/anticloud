import { describe, expect, it } from "vitest";
import {
  displayNameSchema,
  folderPathSchema,
  mimeTypeSchema,
  normalizeFolderPath,
  sanitizeDisplayName,
} from "@/lib/paths";

describe("lib/paths", () => {
  describe("normalizeFolderPath", () => {
    it.each([
      ["", "/"],
      ["/", "/"],
      ["///", "/"],
      [".", "/"],
      ["a", "/a"],
      ["/a/b", "/a/b"],
      ["a/b/", "/a/b"],
      ["//a//b//", "/a/b"],
      ["/a/./b/.", "/a/b"],
      ["  a  /  b  ", "/a/b"],
      ["\\a\\b", "/a/b"],
      ["a\\b/c", "/a/b/c"],
      ["/a\u0000b/c\u001f", "/ab/c"],
      ["/a\u007f/b", "/a/b"],
      ["/Résumé/日本語/📁", "/Résumé/日本語/📁"],
      ["/...", "/..."], // three dots is a legal name, not traversal
      ["/a..b", "/a..b"],
      ["/" + "x".repeat(128), "/" + "x".repeat(128)],
    ])("normalizes %j to %j", (input, expected) => {
      expect(normalizeFolderPath(input)).toBe(expected);
    });

    it.each([
      [".."],
      ["../etc"],
      ["/a/../b"],
      ["/a/.."],
      ["..\\windows"],
      ["/a/ .. /b"], // trimmed to `..`
      ["/a/.\u0000./b"], // control chars stripped to `..`
      ["/" + "x".repeat(129)],
    ])("rejects %j", (input) => {
      expect(normalizeFolderPath(input)).toBeNull();
    });

    it("allows exactly 32 levels and rejects 33", () => {
      const seg = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`).join("/");
      expect(normalizeFolderPath(seg(32))).toBe("/" + seg(32));
      expect(normalizeFolderPath(seg(33))).toBeNull();
    });

    it("does not count dropped empty and dot segments towards the depth limit", () => {
      const deep = Array.from({ length: 32 }, (_, i) => `d${i}`).join("//./");
      expect(normalizeFolderPath(deep)).not.toBeNull();
    });
  });

  describe("folderPathSchema", () => {
    it("transforms to the normalized path", () => {
      expect(folderPathSchema.parse("a//b/")).toBe("/a/b");
    });

    it("reports traversal as 'Invalid folder path'", () => {
      const r = folderPathSchema.safeParse("../x");
      expect(r.success).toBe(false);
      expect(r.error?.issues[0].message).toBe("Invalid folder path");
    });

    it("rejects strings longer than 2048 characters before normalizing", () => {
      const r = folderPathSchema.safeParse("/" + "a/".repeat(1025));
      expect(r.success).toBe(false);
      expect(r.error?.issues[0].code).toBe("too_big");
    });

    it.each([[null], [undefined], [42], [{}], [["a"]]])("rejects non-string %j", (input) => {
      expect(folderPathSchema.safeParse(input).success).toBe(false);
    });
  });

  describe("sanitizeDisplayName", () => {
    it.each([
      ["report.pdf", "report.pdf"],
      ["  spaced.txt  ", "spaced.txt"],
      ["a/b/c.txt", "a_b_c.txt"],
      ["a///b", "a_b"],
      ["../../etc/passwd", ".._.._etc_passwd"],
      ["tab\there\nnew", "tabherenew"],
      ["\u0000\u001f\u007f", ""],
      ["back\\slash", "back\\slash"], // backslashes are kept in display names
      ["日本語ファイル.txt", "日本語ファイル.txt"],
      ["", ""],
    ])("sanitizes %j to %j", (input, expected) => {
      expect(sanitizeDisplayName(input)).toBe(expected);
    });

    it("truncates to 255 characters after trimming", () => {
      expect(sanitizeDisplayName("  " + "n".repeat(300))).toBe("n".repeat(255));
    });
  });

  describe("displayNameSchema", () => {
    it("returns the sanitized name", () => {
      expect(displayNameSchema.parse(" a/b.txt ")).toBe("a_b.txt");
    });

    it.each([[""], ["   "], ["\u0000\n\t"]])("rejects %j as 'Name is required'", (input) => {
      const r = displayNameSchema.safeParse(input);
      expect(r.success).toBe(false);
      expect(r.error?.issues[0].message).toBe("Name is required");
    });

    it("rejects input over 1024 characters", () => {
      expect(displayNameSchema.safeParse("x".repeat(1025)).success).toBe(false);
      expect(displayNameSchema.parse("x".repeat(1024))).toHaveLength(255);
    });

    it.each([[null], [1], [{}]])("rejects non-string %j", (input) => {
      expect(displayNameSchema.safeParse(input).success).toBe(false);
    });
  });

  describe("mimeTypeSchema", () => {
    it.each([
      ["text/plain", "text/plain"],
      ["Text/HTML", "text/html"],
      ["text/plain; charset=utf-8", "text/plain"],
      ["  application/json  ", "application/json"],
      ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      ["image/svg+xml", "image/svg+xml"],
      ["application/x-7z-compressed", "application/x-7z-compressed"],
    ])("accepts %j as %j", (input, expected) => {
      expect(mimeTypeSchema.parse(input)).toBe(expected);
    });

    it.each([
      [""],
      ["text"],
      ["text/"],
      ["/plain"],
      ["text/plain/extra"],
      ["text /plain"],
      ["-text/plain"],
      ["text/<script>"],
      ["téxt/plain"],
      ["; charset=utf-8"],
    ])("rejects %j", (input) => {
      const r = mimeTypeSchema.safeParse(input);
      expect(r.success).toBe(false);
    });

    it("reports a regex failure as 'Invalid MIME type'", () => {
      expect(mimeTypeSchema.safeParse("nope").error?.issues[0].message).toBe("Invalid MIME type");
    });

    it("rejects input longer than 127 characters", () => {
      expect(mimeTypeSchema.safeParse("a/" + "b".repeat(126)).success).toBe(false);
      expect(mimeTypeSchema.safeParse("a/" + "b".repeat(125)).success).toBe(true);
    });
  });
});
