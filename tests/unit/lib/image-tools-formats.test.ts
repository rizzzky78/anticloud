import { describe, expect, it } from "vitest";
import {
  archivePaths,
  encodeToTarget,
  fitSize,
  isAnimated,
  outputName,
  resolveFormat,
  sniffImageKind,
  type ResizeSettings,
} from "@/lib/image-tools/formats";

const bytes = (...parts: (string | number[])[]) =>
  Uint8Array.from(parts.flatMap((part) => (typeof part === "string" ? [...part].map((c) => c.charCodeAt(0)) : part)));

const ftyp = (major: string, ...compatible: string[]) =>
  bytes([0, 0, 0, 16 + compatible.length * 4], "ftyp", major, [0, 0, 0, 0], ...compatible);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const pngChunk = (type: string) => bytes([0, 0, 0, 2], type, [1, 2], [0, 0, 0, 0]);
const png = (...chunks: string[]) => bytes(PNG_SIGNATURE, ...chunks.map((type) => [...pngChunk(type)]));

/** Header without a colour table, then image blocks whose data contains the block marker 0x2c. */
const gif = (frames: number) => {
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x2c, 0x2c, 0];
  const control = [0x21, 0xf9, 4, 0, 0, 0, 0, 0];
  return bytes("GIF89a", [1, 0, 1, 0, 0, 0, 0], ...Array.from({ length: frames }, () => [...control, ...frame]), [0x3b]);
};

const webp = (flags: number) => bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0, flags, 0, 0, 0]);

describe("lib/image-tools/formats sniffImageKind", () => {
  it.each([
    ["jpeg", bytes([0xff, 0xd8, 0xff, 0xe0])],
    ["png", png("IHDR")],
    ["gif", gif(1)],
    ["webp", webp(0)],
    ["bmp", bytes("BM", [0, 0, 0, 0])],
    ["ico", bytes([0, 0, 1, 0, 1, 0])],
    ["tiff", bytes("II", [0x2a, 0, 8, 0])],
    ["tiff", bytes("MM", [0, 0x2a, 0, 8])],
    ["heic", ftyp("heic", "mif1")],
    ["heic", ftyp("mif1", "heic")],
    ["avif", ftyp("avif", "mif1", "miaf")],
    ["avif", ftyp("mif1", "avif")],
    ["svg", bytes('<?xml version="1.0"?>\n<!-- logo -->\n<svg xmlns="http://www.w3.org/2000/svg">')],
  ])("recognises %s from its bytes", (kind, head) => {
    expect(sniffImageKind(head)).toBe(kind);
  });

  it.each([
    ["an empty file", bytes()],
    ["a PDF", bytes("%PDF-1.7")],
    ["an MP4 video", ftyp("isom", "mp41")],
    ["a web page with an inline SVG", bytes("<html><body><svg></svg></body></html>")],
  ])("rejects %s", (_label, head) => {
    expect(sniffImageKind(head)).toBeNull();
  });
});

describe("lib/image-tools/formats isAnimated", () => {
  it.each([
    ["one-frame GIF", gif(1), "gif", false],
    ["two-frame GIF", gif(2), "gif", true],
    ["plain PNG", png("IHDR", "IDAT"), "png", false],
    ["APNG", png("IHDR", "acTL", "IDAT"), "png", true],
    ["still WebP", webp(0x10), "webp", false],
    ["animated WebP", webp(0x12), "webp", true],
    ["still AVIF", ftyp("avif", "mif1"), "avif", false],
    ["AVIF sequence", ftyp("avis", "avif"), "avif", true],
  ] as const)("%s", (_label, data, kind, expected) => {
    expect(isAnimated(data, kind)).toBe(expected);
  });
});

describe("lib/image-tools/formats output rules", () => {
  it("keeps encodable formats and turns the others into JPEG or PNG", () => {
    expect(resolveFormat("keep", "webp", () => true)).toBe("webp");
    expect(resolveFormat("keep", "heic", () => false)).toBe("jpeg");
    expect(resolveFormat("keep", "svg", () => true)).toBe("png");
    expect(resolveFormat("avif", "png", () => true)).toBe("avif");
  });

  it("resizes in proportion and never enlarges", () => {
    const base: ResizeSettings = { mode: "none", maxWidth: null, maxHeight: null, longest: 1000, percent: 50 };
    expect(fitSize(4000, 3000, base)).toEqual({ width: 4000, height: 3000 });
    expect(fitSize(4000, 3000, { ...base, mode: "longest" })).toEqual({ width: 1000, height: 750 });
    expect(fitSize(400, 300, { ...base, mode: "longest" })).toEqual({ width: 400, height: 300 });
    expect(fitSize(4000, 3000, { ...base, mode: "percent" })).toEqual({ width: 2000, height: 1500 });
    expect(fitSize(4000, 3000, { ...base, mode: "fit", maxHeight: 300 })).toEqual({ width: 400, height: 300 });
    expect(fitSize(4000, 3000, { ...base, mode: "fit" })).toEqual({ width: 4000, height: 3000 });
    expect(fitSize(9000, 1, { ...base, mode: "percent", percent: 1 })).toEqual({ width: 90, height: 1 });
  });

  it("names the output after its format", () => {
    expect(outputName("photo.heic", "jpeg", "-small")).toBe("photo-small.jpg");
    expect(outputName("photo.JPEG", "jpeg")).toBe("photo.JPEG");
    expect(outputName("photo.v2.png", "webp")).toBe("photo.v2.webp");
    expect(outputName("photo.png", "png", "../x")).not.toContain("/");
  });

  it("gives every archive entry its own path, ignoring case", () => {
    expect(
      archivePaths([
        { relativeDir: "", name: "a.jpg" },
        { relativeDir: "", name: "A.jpg" },
        { relativeDir: "", name: "a (1).jpg" },
        { relativeDir: "trip", name: "a.jpg" },
      ]),
    ).toEqual(["a.jpg", "A (1).jpg", "a (1) (1).jpg", "trip/a.jpg"]);
  });
});

describe("lib/image-tools/formats encodeToTarget", () => {
  const encoder = (bytesPerStep: number) => {
    const tried: number[] = [];
    return { tried, encode: async (quality: number) => (tried.push(quality), { size: quality * bytesPerStep }) };
  };

  it("stops after one encode when the chosen quality fits", async () => {
    const { tried, encode } = encoder(10);
    expect(await encodeToTarget(encode, 80, 800)).toMatchObject({ quality: 80, fits: true });
    expect(tried).toEqual([80]);
  });

  it("finds the highest quality that fits, within eight encodes", async () => {
    const { tried, encode } = encoder(10);
    expect(await encodeToTarget(encode, 100, 437)).toMatchObject({ quality: 43, fits: true });
    expect(tried.length).toBeLessThanOrEqual(8);
  });

  it("returns the smallest attempt when nothing fits", async () => {
    const { encode } = encoder(1000);
    expect(await encodeToTarget(encode, 90, 10)).toMatchObject({ quality: 1, fits: false });
  });
});
