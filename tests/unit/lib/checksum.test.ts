import { createHash } from "node:crypto";
import { PassThrough, Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { describe, expect, it } from "vitest";
import { hashStream, sha256OfStream } from "@/lib/checksum";

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** Drain a stream into a buffer. */
async function collect(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  await pipeline(
    stream,
    new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk));
        cb();
      },
    }),
  );
  return Buffer.concat(chunks);
}

function chunked(data: Buffer, size: number): Readable {
  const parts: Buffer[] = [];
  for (let i = 0; i < data.length; i += size) parts.push(data.subarray(i, i + size));
  return Readable.from(parts, { objectMode: false });
}

describe("lib/checksum", () => {
  describe("hashStream", () => {
    it("passes bytes through unchanged and reports digest, length and head", async () => {
      const data = Buffer.from("hello world");
      const h = hashStream(Readable.from([data]));
      const out = await collect(h.stream);
      expect(out.equals(data)).toBe(true);
      expect(h.digest()).toBe(sha256(data));
      expect(h.bytes()).toBe(data.length);
      expect(h.head().equals(data)).toBe(true);
    });

    it("hashes an empty source", async () => {
      const h = hashStream(Readable.from([]));
      await collect(h.stream);
      expect(h.digest()).toBe(EMPTY_SHA256);
      expect(h.bytes()).toBe(0);
      expect(h.head()).toHaveLength(0);
    });

    it("caps head at headBytes across many small chunks", async () => {
      const data = Buffer.alloc(5000);
      for (let i = 0; i < data.length; i++) data[i] = i % 251;
      const h = hashStream(chunked(data, 7), 100);
      const out = await collect(h.stream);
      expect(out.equals(data)).toBe(true);
      expect(h.head().equals(data.subarray(0, 100))).toBe(true);
      expect(h.bytes()).toBe(5000);
      expect(h.digest()).toBe(sha256(data));
    });

    it("defaults head to the first 1024 bytes", async () => {
      const data = Buffer.alloc(4096, 0x61);
      const h = hashStream(chunked(data, 1000));
      await collect(h.stream);
      expect(h.head()).toHaveLength(1024);
    });

    it("keeps a short head when the source is smaller than headBytes", async () => {
      const h = hashStream(Readable.from([Buffer.from("abc")]), 1024);
      await collect(h.stream);
      expect(h.head().toString()).toBe("abc");
    });

    it("headBytes = 0 captures nothing", async () => {
      const h = hashStream(Readable.from([Buffer.from("abc")]), 0);
      await collect(h.stream);
      expect(h.head()).toHaveLength(0);
    });

    it("throws when the digest is read before the stream finished", () => {
      const source = new PassThrough();
      const h = hashStream(source);
      expect(() => h.digest()).toThrow("Hash not finalized: stream has not finished");
      source.destroy();
    });

    it("propagates a source error into the hashing stream", async () => {
      const source = new PassThrough();
      const h = hashStream(source);
      const done = collect(h.stream);
      source.write(Buffer.from("partial"));
      source.destroy(new Error("client aborted"));
      await expect(done).rejects.toThrow();
      expect(() => h.digest()).toThrow(/not finalized/);
    });

    it("produces the same digest regardless of chunking", async () => {
      const data = Buffer.from("The quick brown fox jumps over the lazy dog".repeat(50));
      const digests = await Promise.all(
        [1, 13, 4096].map(async (size) => {
          const h = hashStream(chunked(data, size));
          await collect(h.stream);
          return h.digest();
        }),
      );
      expect(new Set(digests)).toEqual(new Set([sha256(data)]));
    });
  });

  describe("sha256OfStream", () => {
    it.each([
      ["empty", Buffer.alloc(0)],
      ["ascii", Buffer.from("abc")],
      ["unicode", Buffer.from("日本語 ✓", "utf8")],
      ["1 MiB binary", Buffer.alloc(1024 * 1024, 0xab)],
    ])("hashes %s content", async (_label, data) => {
      await expect(sha256OfStream(chunked(data, 65536))).resolves.toEqual({
        sha256: data.length ? sha256(data) : EMPTY_SHA256,
        bytes: data.length,
      });
    });

    it("accepts string chunks from a non-buffer readable", async () => {
      const source = Readable.from(["ab", "c"], { objectMode: true });
      await expect(sha256OfStream(source)).resolves.toEqual({ sha256: sha256("abc"), bytes: 3 });
    });

    it("counts bytes, not characters, for multi-byte strings", async () => {
      const source = Readable.from(["é"], { objectMode: true });
      await expect(sha256OfStream(source)).resolves.toEqual({ sha256: sha256("é"), bytes: 2 });
    });

    it("rejects when the source errors", async () => {
      const source = new Readable({
        read() {
          this.destroy(new Error("boom"));
        },
      });
      await expect(sha256OfStream(source)).rejects.toThrow("boom");
    });
  });
});
