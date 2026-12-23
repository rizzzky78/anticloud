/**
 * Pure rules shared by the image tools: what a file really is, which format it
 * becomes, how large the output is and what it is called. No browser APIs, so
 * the page, the workers and the unit tests all use it.
 */
import { nextFreeName, sanitizeDisplayName, splitExtension } from "@/lib/paths";

export type ImageKind =
  | "jpeg" | "png" | "webp" | "avif" | "gif" | "bmp" | "ico" | "svg" | "heic" | "tiff";

export type OutputFormat = "jpeg" | "png" | "webp" | "avif";

export const KIND_MIME: Record<ImageKind, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  heic: "image/heic",
  tiff: "image/tiff",
};

export const FORMAT_LABEL: Record<OutputFormat, string> = {
  jpeg: "JPEG",
  png: "PNG",
  webp: "WebP",
  avif: "AVIF",
};

const FORMAT_EXTENSION: Record<OutputFormat, string> = {
  jpeg: "jpg",
  png: "png",
  webp: "webp",
  avif: "avif",
};

/**
 * For file inputs. Extensions are listed as well as `image/*` because some
 * systems report no type for HEIC and TIFF and would grey those files out.
 */
export const IMAGE_ACCEPT = "image/*,.heic,.heif,.tif,.tiff,.avif,.ico,.svg";

/** Same cap as the backend's decoders. */
export const MAX_PIXELS = 100_000_000;
/** Longest side a browser canvas can hold. */
export const MAX_SIDE = 16_384;
/** Bytes `sniffImageKind` needs: enough to pass an SVG's XML prologue and comments. */
export const SNIFF_BYTES = 4096;

/** An expected failure whose message is written for the user. */
export class ImageToolError extends Error {
  override name = "ImageToolError";
}

const ascii = (bytes: Uint8Array, start: number, end: number) =>
  String.fromCharCode(...bytes.subarray(start, end));

/** Brands of an ISO-BMFF `ftyp` box: the major one, then the compatible ones. */
function isoBrands(bytes: Uint8Array): string[] {
  if (ascii(bytes, 4, 8) !== "ftyp") return [];
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  const brands = [ascii(bytes, 8, 12)];
  for (let at = 16; at + 4 <= Math.min(size, bytes.length); at += 4) brands.push(ascii(bytes, at, at + 4));
  return brands;
}

const HEIC_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"]);

/** What the bytes are, whatever the file is called; `null` when it is not a supported image. */
export function sniffImageKind(head: Uint8Array): ImageKind | null {
  if (head.length < 4) return null;
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  if (head[0] === 0x89 && ascii(head, 1, 4) === "PNG") return "png";
  const magic = ascii(head, 0, 4);
  if (magic === "GIF8") return "gif";
  if (magic === "RIFF" && ascii(head, 8, 12) === "WEBP") return "webp";
  if (magic === "II*\0" || magic === "MM\0*") return "tiff";
  if (magic === "\0\0\x01\0") return "ico";
  if (magic.startsWith("BM")) return "bmp";
  const brands = isoBrands(head);
  /** AVIF first: its files also list the generic `mif1` brand. */
  if (brands.some((b) => b === "avif" || b === "avis")) return "avif";
  if (brands.some((b) => HEIC_BRANDS.has(b))) return "heic";
  const text = new TextDecoder().decode(head);
  if (/<svg[\s>]/i.test(text) && !/<html[\s>]/i.test(text)) return "svg";
  return null;
}

/** GIF: more than one image block. Walks the blocks, since image data can hold any byte. */
function isAnimatedGif(b: Uint8Array): boolean {
  const colorTable = (flags: number) => (flags & 0x80 ? 3 * 2 ** ((flags & 7) + 1) : 0);
  let at = 13 + colorTable(b[10]);
  let frames = 0;
  while (at < b.length) {
    if (b[at] === 0x2c) {
      frames += 1;
      if (frames > 1) return true;
      at += 10 + colorTable(b[at + 9]) + 1;
    } else if (b[at] === 0x21) {
      at += 2;
    } else {
      return false;
    }
    while (at < b.length && b[at] !== 0) at += b[at] + 1;
    at += 1;
  }
  return false;
}

/** APNG: an `acTL` chunk before the first image data. */
function isAnimatedPng(b: Uint8Array): boolean {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  for (let at = 8; at + 8 <= b.length; at += 12 + view.getUint32(at)) {
    const type = ascii(b, at + 4, at + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
  }
  return false;
}

/** Whether the file holds an animation, which re-encoding would reduce to one frame. */
export function isAnimated(bytes: Uint8Array, kind: ImageKind): boolean {
  switch (kind) {
    case "gif":
      return isAnimatedGif(bytes);
    case "png":
      return isAnimatedPng(bytes);
    case "webp":
      return ascii(bytes, 12, 16) === "VP8X" && (bytes[20] & 0x02) !== 0;
    case "avif":
      return isoBrands(bytes).includes("avis");
    default:
      return false;
  }
}

/**
 * The format an image is written in. "keep" falls back to JPEG, or to PNG with
 * transparency, for kinds that have no encoder here (HEIC, TIFF, BMP, …).
 */
export function resolveFormat(
  choice: "keep" | OutputFormat,
  kind: ImageKind,
  hasAlpha: () => boolean,
): OutputFormat {
  if (choice !== "keep") return choice;
  if (kind in FORMAT_EXTENSION) return kind as OutputFormat;
  return hasAlpha() ? "png" : "jpeg";
}

export interface ResizeSettings {
  mode: "none" | "fit" | "longest" | "percent";
  /** `null` leaves that side unlimited. */
  maxWidth: number | null;
  maxHeight: number | null;
  longest: number;
  percent: number;
}

/** Output size with the aspect ratio kept. Never larger than the source. */
export function fitSize(width: number, height: number, resize: ResizeSettings): { width: number; height: number } {
  let scale = 1;
  if (resize.mode === "fit") {
    scale = Math.min((resize.maxWidth ?? Infinity) / width, (resize.maxHeight ?? Infinity) / height);
  } else if (resize.mode === "longest") {
    scale = resize.longest / Math.max(width, height);
  } else if (resize.mode === "percent") {
    scale = resize.percent / 100;
  }
  if (!(scale < 1)) return { width, height };
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * The best quality up to `maxQuality` whose output fits `maxBytes`, by binary
 * search (at most eight encodes). When nothing fits, the smallest attempt.
 */
export async function encodeToTarget<T extends { size: number }>(
  encode: (quality: number) => Promise<T>,
  maxQuality: number,
  maxBytes: number,
): Promise<{ output: T; quality: number; fits: boolean }> {
  const first = await encode(maxQuality);
  if (first.size <= maxBytes) return { output: first, quality: maxQuality, fits: true };
  let best: { output: T; quality: number } | null = null;
  let smallest = { output: first, quality: maxQuality };
  let low = 1;
  let high = maxQuality - 1;
  while (low <= high) {
    const quality = Math.floor((low + high) / 2);
    const output = await encode(quality);
    if (output.size < smallest.output.size) smallest = { output, quality };
    if (output.size <= maxBytes) {
      best = { output, quality };
      low = quality + 1;
    } else {
      high = quality - 1;
    }
  }
  return best ? { ...best, fits: true } : { ...smallest, fits: false };
}

/** `photo.heic` → `photo-small.jpg`. An extension that already fits is kept as written. */
export function outputName(original: string, format: OutputFormat, suffix = ""): string {
  const { base, ext } = splitExtension(original);
  const written = ext.slice(1).toLowerCase();
  const matches = written === FORMAT_EXTENSION[format] || (format === "jpeg" && written === "jpeg");
  const extension = matches ? ext : `.${FORMAT_EXTENSION[format]}`;
  const name = sanitizeDisplayName(`${base}${suffix}`).slice(0, 255 - extension.length);
  return `${name || "image"}${extension}`;
}

/** Ignores case, because Windows and macOS would overwrite `A.jpg` with `a.jpg`. */
class NameSet extends Set<string> {
  override has(name: string) {
    return super.has(name.toLowerCase());
  }
  override add(name: string) {
    return super.add(name.toLowerCase());
  }
}

/** One archive path per file: folders kept, a repeated name gets ` (1)`. */
export function archivePaths(files: { relativeDir: string; name: string }[]): string[] {
  const folders = new Map<string, NameSet>();
  return files.map(({ relativeDir, name }) => {
    const key = relativeDir.toLowerCase();
    const taken = folders.get(key) ?? new NameSet();
    folders.set(key, taken);
    const free = taken.has(name) ? nextFreeName(name, taken) : name;
    taken.add(free);
    return relativeDir ? `${relativeDir}/${free}` : free;
  });
}
