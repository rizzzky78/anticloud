import { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { getObjectStream } from "@/lib/storage";
import { createZipNamer } from "@/lib/zip-names";

export interface ZipWriter {
  /**
   * Append one stored object as `<dir>/<displayName>` (names sanitized and
   * de-duplicated per directory). Returns false when the object could not be
   * read; the error stays in the server log.
   */
  addObject(displayName: string, objectKey: string, dir?: string): Promise<boolean>;
  addText(name: string, text: string): void;
}

/** `a/../b//c` → `a/b/c` with each segment stripped of separators and dots. */
function safeDir(dir: string): string {
  return dir
    .split("/")
    .map((s) => s.replace(/[\u0000-\u001f\u007f\\]/g, "").replace(/^\.+/, "").trim())
    .filter(Boolean)
    .join("/");
}

/**
 * Stream a ZIP of stored objects as a Web stream with backpressure.
 *
 * Store mode (no compression): stored blobs are usually already-compressed
 * media, so deflate would only burn CPU. `fill` appends entries; the archive
 * is finalized when it resolves. A genuine archive error destroys the stream
 * so the client download fails fast instead of hanging on a truncated file.
 */
export function zipObjects(fill: (zip: ZipWriter) => Promise<void>): ReadableStream<Uint8Array> {
  // archiver v8 exposes named format classes (ESM): `new ZipArchive(opts)`.
  const archive = new ZipArchive({ zlib: { level: 0 } });

  archive.on("warning", (err: NodeJS.ErrnoException) => {
    if (err?.code === "ENOENT") {
      console.warn("Archive warning:", err);
    } else {
      console.error("Archive error (warning channel):", err);
      archive.destroy(err);
    }
  });
  archive.on("error", (err: Error) => {
    console.error("Archive error:", err);
    archive.destroy(err);
  });

  const namers = new Map<string, (name: string) => string>();
  const writer: ZipWriter = {
    async addObject(displayName, objectKey, dir = "") {
      const folder = safeDir(dir);
      let namer = namers.get(folder);
      if (!namer) {
        namer = createZipNamer();
        namers.set(folder, namer);
      }
      try {
        const stream = await getObjectStream(objectKey);
        const name = namer(displayName);
        archive.append(stream, { name: folder ? `${folder}/${name}` : name });
        return true;
      } catch (err) {
        console.error(`[zip] Failed to read ${objectKey}:`, err);
        return false;
      }
    },
    addText(name, text) {
      archive.append(text, { name });
    },
  };

  // archiver emits data as the client consumes it; Readable.toWeb() applies
  // backpressure, so 'data' events must NOT be pumped into a writer manually.
  (async () => {
    await fill(writer);
    await archive.finalize();
  })().catch((err) => {
    console.error("Archive build error:", err);
    archive.destroy(err);
  });

  return Readable.toWeb(archive) as unknown as ReadableStream<Uint8Array>;
}
