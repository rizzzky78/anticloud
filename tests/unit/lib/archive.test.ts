import { downloadZip } from "client-zip";
import { describe, expect, it } from "vitest";
import { ArchiveError, cleanEntryPath, listFolder, openArchive } from "@/lib/archive";

const encoder = new TextEncoder();

/** One TAR member: header with a valid checksum, then the padded content. */
function tarMember(name: string, content: string, type = "0"): Uint8Array<ArrayBuffer> {
  const data = encoder.encode(content);
  const out = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  const put = (at: number, value: string) => out.set(encoder.encode(value), at);
  put(0, name);
  put(124, `${data.length.toString(8).padStart(11, "0")}\0`);
  put(136, `${(1_700_000_000).toString(8).padStart(11, "0")}\0`);
  put(148, "        ");
  put(156, type);
  put(257, "ustar\0");
  put(148, `${out.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `);
  out.set(data, 512);
  return out;
}

const longPath = `deep/${"x".repeat(120)}.txt`;
const paxPath = ` path=${longPath}\n`;
const tar = new Blob([
  tarMember("docs/", "", "5"),
  tarMember("docs/a.txt", "alpha"),
  tarMember("pax", `${paxPath.length + 3}${paxPath}`, "x"),
  tarMember("short", "long name"),
  tarMember("../../etc/passwd", "escape"),
  new Uint8Array(1024),
]);

const contents = async (archive: Blob, name: string) =>
  Promise.all((await openArchive(archive, name)).map(async (e) => [e.path, await (await e.read()).text()]));

const TAR_CONTENTS = [
  ["docs/a.txt", "alpha"],
  [longPath, "long name"],
  ["etc/passwd", "escape"],
];

describe("lib/archive", () => {
  it("reads a ZIP", async () => {
    const zip = await downloadZip([
      { name: "a/one.txt", input: "one" },
      { name: "two.txt", input: "two" },
    ]).blob();
    expect(await contents(zip, "x.zip")).toEqual([["a/one.txt", "one"], ["two.txt", "two"]]);
  });

  it("reads a TAR with PAX long names, skipping folders and cleaning paths", async () => {
    expect(await contents(tar, "x.tar")).toEqual(TAR_CONTENTS);
  });

  it("reads a gzipped TAR, and a plain GZIP as one file", async () => {
    const gzip = (blob: Blob) => new Response(blob.stream().pipeThrough(new CompressionStream("gzip"))).blob();
    expect(await contents(await gzip(tar), "x.tar.gz")).toEqual(TAR_CONTENTS);
    expect(await contents(await gzip(new Blob(["line"])), "app.log.gz")).toEqual([["app.log", "line"]]);
  });

  it("rejects other content and cut-off archives", async () => {
    await expect(openArchive(new Blob(["plain text"]), "x.zip")).rejects.toThrow(ArchiveError);
    await expect(openArchive(tar.slice(0, 1024 + 4), "x.tar")).rejects.toThrow(ArchiveError);
  });

  it.each([
    ["..\\..\\win\\evil.dll", "win/evil.dll"],
    ["C:/temp/./a.txt", "temp/a.txt"],
    ["/abs//b\u0000.txt", "abs/b.txt"],
    ["../", ""],
  ])("cleanEntryPath(%j) → %j", (raw, expected) => {
    expect(cleanEntryPath(raw)).toBe(expected);
  });

  it("lists one folder at a time", async () => {
    const entries = await openArchive(tar, "x.tar");
    expect(listFolder(entries, "").folders.map((f) => f.name)).toEqual(["deep", "docs", "etc"]);
    expect(listFolder(entries, "docs").files.map((f) => f.name)).toEqual(["a.txt"]);
  });
});
