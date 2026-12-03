import { describe, expect, it } from "vitest";
import { zipObjects } from "@/lib/zip-stream";
import { buildObjectKey, putObject } from "@/lib/storage";
import { unzip } from "../../../helpers/files-core";

async function collect(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
  return Buffer.from(await new Response(stream).arrayBuffer());
}

async function stored(text: string) {
  const { key } = buildObjectKey();
  await putObject(key, text);
  return key;
}

describe("lib/zip-stream", () => {
  it("streams stored objects into a ZIP with safe, de-duplicated names per directory", async () => {
    const a = await stored("first report");
    const b = await stored("second report");
    const c = await stored("nested");
    const d = await stored("evil");
    const results: boolean[] = [];

    const zip = await collect(
      zipObjects(async (w) => {
        results.push(await w.addObject("report.pdf", a));
        results.push(await w.addObject("REPORT.pdf", b));
        results.push(await w.addObject("report.pdf", c, "sub/../dir//x"));
        results.push(await w.addObject("../../etc/passwd", d, "..\\up"));
        w.addText("manifest.txt", "hello manifest");
      }),
    );

    expect(results).toEqual([true, true, true, true]);
    const entries = unzip(zip);
    expect(entries.map((e) => e.name)).toEqual([
      "report.pdf",
      "REPORT (2).pdf",
      "sub/dir/x/report.pdf",
      "up/_.._etc_passwd",
      "manifest.txt",
    ]);
    expect(entries.map((e) => e.data.toString())).toEqual([
      "first report",
      "second report",
      "nested",
      "evil",
      "hello manifest",
    ]);
  });

  it("reports false for an object that cannot be read and still finalises the archive", async () => {
    const ok = await stored("present");
    let missing: boolean | undefined;
    const zip = await collect(
      zipObjects(async (w) => {
        missing = await w.addObject("gone.txt", "files/does/not/exist");
        await w.addObject("ok.txt", ok);
      }),
    );
    expect(missing).toBe(false);
    expect(unzip(zip).map((e) => e.name)).toEqual(["ok.txt"]);
  });

  it("produces an empty but valid archive when nothing is added", async () => {
    const zip = await collect(zipObjects(async () => {}));
    expect(unzip(zip)).toEqual([]);
  });
});
