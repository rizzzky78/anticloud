import { AppError } from "@/lib/result";

const ascii = (b: Buffer, start: number, end: number) => b.subarray(start, end).toString("latin1");

/**
 * Magic-byte signatures of the types `lib/content-headers.ts` renders inline
 * (raster images and PDF). Everything else is served as a download or as
 * text/plain under a sandbox CSP, so its declared type cannot cause harm.
 * ponytail: audio/video are not sniffed — they render only in media
 * elements, under nosniff and a sandbox CSP.
 */
const SIGNATURES: { mime: string; matches: (b: Buffer) => boolean }[] = [
  { mime: "image/png", matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", matches: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/gif", matches: (b) => ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a" },
  { mime: "image/webp", matches: (b) => ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 12) === "WEBP" },
  // ISO-BMFF: "ftyp" box whose major or compatible brands include AVIF.
  { mime: "image/avif", matches: (b) => ascii(b, 4, 8) === "ftyp" && /avi[fs]/.test(ascii(b, 8, 64)) },
  { mime: "image/bmp", matches: (b) => ascii(b, 0, 2) === "BM" },
  { mime: "image/x-icon", matches: (b) => b.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00])) },
  // Readers accept a PDF header anywhere in the first 1024 bytes.
  { mime: "application/pdf", matches: (b) => ascii(b, 0, 1024).includes("%PDF-") },
];

const VERIFIED_TYPES = new Set(SIGNATURES.map((s) => s.mime));

const EXTENSION_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
};

/**
 * The inline-rendered type a file name's extension claims, or null. Passing
 * it to `resolveUploadMime` as the declared type makes "x.pdf" or "x.png"
 * prove its content, whatever Content-Type the client sent.
 */
export function mimeForExtension(name: string): string | null {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? (EXTENSION_TYPES[name.slice(dot + 1).toLowerCase()] ?? null) : null;
}

/** The verified type the content's leading bytes prove, or null. */
export function sniffMime(head: Buffer): string | null {
  return SIGNATURES.find((s) => s.matches(head))?.mime ?? null;
}

/**
 * Check an upload's leading bytes against its declared MIME type and return
 * the type to store:
 *   - declared inline-rendered type (or a generic octet-stream) whose bytes
 *     match a known signature → that signature's type (fixes wrong labels);
 *   - declared inline-rendered type the bytes do NOT match → rejected, so
 *     nothing is ever served inline under a type it does not have;
 *   - anything else → the declared type (served safely by content-headers).
 */
export function resolveUploadMime(declared: string, head: Buffer): string {
  const inline = VERIFIED_TYPES.has(declared);
  if (!inline && declared !== "application/octet-stream") return declared;
  const sniffed = sniffMime(head);
  if (sniffed) return sniffed;
  if (inline) throw AppError.badRequest("The file's content does not match its type");
  return declared;
}
