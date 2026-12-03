import { describe, expect, it } from "vitest";
import { createZipNamer } from "@/lib/zip-names";

describe("lib/zip-names createZipNamer", () => {
  it.each([
    ["report.pdf", "report.pdf"],
    ["  padded.txt  ", "padded.txt"],
    ["a/b/c.txt", "a_b_c.txt"],
    ["../../etc/passwd", "_.._etc_passwd"], // leading dots stripped: no zip-slip
    ["/abs/path.txt", "_abs_path.txt"],
    [".hidden", "hidden"],
    ["...", "file"],
    ["", "file"],
    ["   ", "file"],
    ["\u0000\u001f", "file"],
    ["new\nline.txt", "newline.txt"],
    ["日本語.txt", "日本語.txt"],
    ["back\\slash.txt", "back\\slash.txt"],
  ])("cleans %j to %j", (input, expected) => {
    expect(createZipNamer()(input)).toBe(expected);
  });

  it("de-duplicates repeated names with a numbered suffix before the extension", () => {
    const name = createZipNamer();
    expect(name("report.pdf")).toBe("report.pdf");
    expect(name("report.pdf")).toBe("report (2).pdf");
    expect(name("report.pdf")).toBe("report (3).pdf");
  });

  it("compares names case-insensitively", () => {
    const name = createZipNamer();
    expect(name("Report.PDF")).toBe("Report.PDF");
    expect(name("report.pdf")).toBe("report (2).pdf");
  });

  it("appends the suffix to names without an extension", () => {
    const name = createZipNamer();
    expect(name("README")).toBe("README");
    expect(name("README")).toBe("README (2)");
  });

  it("treats only the last dot as the extension", () => {
    const name = createZipNamer();
    name("archive.tar.gz");
    expect(name("archive.tar.gz")).toBe("archive.tar (2).gz");
  });

  it("skips suffixes already taken by real names", () => {
    const name = createZipNamer();
    expect(name("a (2).txt")).toBe("a (2).txt");
    expect(name("a.txt")).toBe("a.txt");
    expect(name("a.txt")).toBe("a (3).txt");
  });

  it("de-duplicates fallback names", () => {
    const name = createZipNamer();
    expect(name("")).toBe("file");
    expect(name("...")).toBe("file (2)");
  });

  it("keeps separate namers independent", () => {
    const a = createZipNamer();
    const b = createZipNamer();
    expect(a("x.txt")).toBe("x.txt");
    expect(b("x.txt")).toBe("x.txt");
  });

  it("never produces a duplicate across many collisions", () => {
    const name = createZipNamer();
    const out = Array.from({ length: 200 }, () => name("same.bin"));
    expect(new Set(out.map((n) => n.toLowerCase())).size).toBe(200);
    expect(out.at(-1)).toBe("same (200).bin");
  });
});
