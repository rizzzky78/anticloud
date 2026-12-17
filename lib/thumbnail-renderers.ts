import { execFile } from "node:child_process";
import { createWriteStream, openAsBlob } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { env } from "@/lib/env";
import { fileExtension, previewKindFor } from "@/lib/preview-kind";
import { getObjectStream, getPartialObjectStream, presignedGetUrl } from "@/lib/storage";

/**
 * Preview renderers (plan/phase-26 §3).
 *
 * Each kind turns stored content into a PNG (or, for raster images, the
 * original bytes); `lib/thumbnails.ts` then resizes that to the final WebP.
 * External tools always run through `execFile` with an args array, never a
 * shell. A renderer resolves `null` for "nothing to picture", which is a final
 * outcome, and throws for errors worth a retry.
 */

export type RenderKind = "image" | "svg" | "pdf" | "office" | "video" | "audio" | "text";

/** What a renderer needs to know about the stored content. */
export interface RenderSource {
  objectKey: string;
  /** Size of the stored object in bytes. */
  size: number;
}

export interface Renderer {
  kind: RenderKind;
  /** Largest source the kind accepts (Infinity for range or prefix reads). */
  maxBytes: number;
  render(source: RenderSource): Promise<Buffer | null>;
}

const MB = 1024 * 1024;

/**
 * Per-kind source caps. ponytail: constants, promote to env when someone
 * needs to tune them.
 */
export const RENDER_MAX_BYTES: Record<RenderKind, number> = {
  image: 80 * MB,
  svg: 5 * MB,
  pdf: 200 * MB,
  office: 100 * MB,
  video: Infinity,
  audio: Infinity,
  text: Infinity,
};

const EXEC_TIMEOUT_MS = 60_000;
const EXEC_MAX_BUFFER = 20 * MB;
const GOTENBERG_TIMEOUT_MS = 120_000;
const MEDIA_URL_TTL_SECONDS = 5 * 60;
const TEXT_PREFIX_BYTES = 64 * 1024;
const TEXT_LINES = 40;
const TEXT_COLUMNS = 80;

/** Raster formats sharp decodes safely (the Phase 18 set). */
const RASTER_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/tiff",
  "image/bmp",
  "image/heic",
  "image/heif",
]);

/**
 * Extensions LibreOffice converts. They double as the temp file's name, so
 * only a member of this set ever reaches Gotenberg.
 */
const OFFICE_EXTENSIONS = new Set([
  "docx", "docm", "dotx", "dotm", "xlsx", "xlsm", "xlsb", "pptx", "ppsx", "pptm",
  "doc", "dot", "odt", "ott", "rtf", "wpd", "ppt", "pps", "odp", "xls", "ods", "csv", "tsv",
]);

/** Extension for office content whose name carries none, by MIME type. */
const OFFICE_EXTENSION_BY_TYPE: Record<string, string> = {
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-word.document.macroenabled.12": "docm",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template": "dotx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-excel.sheet.macroenabled.12": "xlsm",
  "application/vnd.ms-excel.sheet.binary.macroenabled.12": "xlsb",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow": "ppsx",
  "application/vnd.ms-powerpoint.presentation.macroenabled.12": "pptm",
  "application/msword": "doc",
  "application/rtf": "rtf",
  "text/rtf": "rtf",
  "application/vnd.ms-excel": "xls",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.oasis.opendocument.text": "odt",
  "application/vnd.oasis.opendocument.spreadsheet": "ods",
  "application/vnd.oasis.opendocument.presentation": "odp",
  "text/csv": "csv",
  "text/tab-separated-values": "tsv",
};

const FFMPEG_BASE = ["-hide_banner", "-loglevel", "error", "-protocol_whitelist", "http,https,tcp,tls"];
const VIDEO_FORMATS = "mov,mp4,m4a,3gp,matroska,webm,avi,mpegts,flv,ogg,asf";
/**
 * The §3 list has no pure audio demuxers, which would refuse every MP3, WAV
 * and FLAC, so audio adds them. Playlist and concat demuxers stay excluded.
 */
const AUDIO_FORMATS = `${VIDEO_FORMATS},mp3,wav,flac,aac,aiff,caf,wv,ape`;

function normalizeType(mimeType: string): string {
  return mimeType.split(";")[0].trim().toLowerCase();
}

/** The validated extension for office content, or null when it is not office. */
export function officeExtension(mimeType: string, displayName: string): string | null {
  const ext = fileExtension(displayName);
  if (OFFICE_EXTENSIONS.has(ext)) return ext;
  return OFFICE_EXTENSION_BY_TYPE[normalizeType(mimeType)] ?? null;
}

/** Which renderer kind pictures this content, or null for "keep the type icon". */
export function renderKindFor(mimeType: string, displayName: string): RenderKind | null {
  const t = normalizeType(mimeType);
  // Sniffed raster types win over the name: their bytes are known images.
  if (RASTER_TYPES.has(t)) return "image";
  if (t === "image/svg+xml") return "svg";
  if (officeExtension(t, displayName)) return "office";

  switch (previewKindFor(t, displayName)) {
    case "docx":
    case "sheet":
    case "slides":
      return "office";
    case "text":
    case "markdown":
      return "text";
    case "pdf":
      return "pdf";
    case "video":
      return "video";
    case "audio":
      return "audio";
    default:
      return null;
  }
}

const RENDERERS: Record<Exclude<RenderKind, "office">, Renderer["render"]> = {
  image: renderImage,
  svg: renderSvg,
  pdf: renderPdf,
  video: renderVideo,
  audio: renderAudio,
  text: renderText,
};

/** The renderer for this content, or null when no preview is made for it. */
export function rendererFor(mimeType: string, displayName: string): Renderer | null {
  const kind = renderKindFor(mimeType, displayName);
  if (!kind) return null;
  const render: Renderer["render"] =
    kind === "office"
      ? (source) => renderOffice(source, officeExtension(mimeType, displayName)!)
      : RENDERERS[kind];
  return { kind, maxBytes: RENDER_MAX_BYTES[kind], render };
}

const missingWarned = new Set<RenderKind>();

/**
 * Run a tool and return its stdout. A missing binary (ENOENT, e.g. a dev box
 * without ffmpeg) resolves null and warns once per kind per process.
 */
export function run(bin: string, args: string[], opts: { kind: RenderKind }): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { encoding: "buffer", timeout: EXEC_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: EXEC_MAX_BUFFER, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (!missingWarned.has(opts.kind)) {
            missingWarned.add(opts.kind);
            console.warn(`[thumbnails] "${bin}" is not installed; ${opts.kind} previews are disabled.`);
          }
          return resolve(null);
        }
        const detail = stderr.toString("utf8").trim().slice(0, 500);
        reject(new Error(`${bin} failed${err.killed ? " (timed out)" : ""}${detail ? `: ${detail}` : ""}`));
      },
    );
  });
}

/** Throws once a stream passes `limit` bytes (the Phase 18 memory guard). */
function byteLimit(limit: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > limit) callback(new Error("Source too large for a preview"));
      else callback(null, chunk);
    },
  });
}

async function collect(stream: Readable, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) {
      stream.destroy();
      throw new Error("Source too large for a preview");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Copy an object into a local file, stopping past `limit` bytes. */
async function downloadTo(objectKey: string, dest: string, limit: number): Promise<void> {
  await pipeline(await getObjectStream(objectKey), byteLimit(limit), createWriteStream(dest));
}

/** Run `work` in a fresh private temp directory that is always removed. */
async function withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "anticloud-thumb-"));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Raster images go to the shared sharp step as they are. */
async function renderImage(source: RenderSource): Promise<Buffer> {
  return collect(await getObjectStream(source.objectKey), RENDER_MAX_BYTES.image);
}

function isLocalRef(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v.startsWith("#") || v.startsWith("data:");
}

/**
 * True when an SVG loads nothing from outside itself: every `href` /
 * `xlink:href` and CSS `url()` is a fragment or a `data:` URI, and there are
 * no entity declarations or `@import`s.
 */
export function svgIsSelfContained(svg: string): boolean {
  if (/<!ENTITY/i.test(svg) || /@import/i.test(svg)) return false;
  for (const m of svg.matchAll(/\bhref\s*=\s*(["'])([\s\S]*?)\1/gi)) {
    if (!isLocalRef(m[2])) return false;
  }
  for (const m of svg.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)) {
    if (!isLocalRef(m[2])) return false;
  }
  return true;
}

async function renderSvg(source: RenderSource): Promise<Buffer | null> {
  const bytes = await collect(await getObjectStream(source.objectKey), RENDER_MAX_BYTES.svg);
  if (!svgIsSelfContained(bytes.toString("utf8"))) return null;
  const { default: sharp } = await import("sharp");
  return sharp(bytes, { density: 96, failOn: "error" }).png().toBuffer();
}

/** Page 1 of a local PDF as a PNG. */
async function pdfFileToPng(dir: string, pdfPath: string): Promise<Buffer | null> {
  const outBase = join(dir, "page");
  const ran = await run(
    "pdftoppm",
    ["-f", "1", "-l", "1", "-singlefile", "-scale-to", "640", "-png", pdfPath, outBase],
    { kind: "pdf" },
  );
  if (!ran) return null;
  return readFile(`${outBase}.png`);
}

async function renderPdf(source: RenderSource): Promise<Buffer | null> {
  return withTempDir(async (dir) => {
    const input = join(dir, "input.pdf");
    await downloadTo(source.objectKey, input, RENDER_MAX_BYTES.pdf);
    return pdfFileToPng(dir, input);
  });
}

/**
 * Convert page 1 through Gotenberg (LibreOffice in its own container), then
 * picture it like a PDF. The temp file is named `input.<ext>` from the
 * validated extension, never the user's file name.
 */
async function renderOffice(source: RenderSource, ext: string): Promise<Buffer | null> {
  if (!env.GOTENBERG_URL) return null;
  const endpoint = `${env.GOTENBERG_URL.replace(/\/+$/, "")}/forms/libreoffice/convert`;

  return withTempDir(async (dir) => {
    const input = join(dir, `input.${ext}`);
    await downloadTo(source.objectKey, input, RENDER_MAX_BYTES.office);

    const form = new FormData();
    form.append("files", await openAsBlob(input), `input.${ext}`);
    form.append("nativePageRanges", "1-1");
    const res = await fetch(endpoint, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(GOTENBERG_TIMEOUT_MS),
    });
    // 4xx: corrupt or unsupported document, a final outcome. 5xx: retry.
    if (res.status >= 400 && res.status < 500) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Gotenberg responded ${res.status}`);
    }

    const pdf = join(dir, "converted.pdf");
    await writeFile(pdf, Buffer.from(await res.arrayBuffer()));
    return pdfFileToPng(dir, pdf);
  });
}

function pngToStdout(): string[] {
  return ["-f", "image2pipe", "-c:v", "png", "pipe:1"];
}

/** A frame near 1 s; clips shorter than that retry from the first frame. */
async function renderVideo(source: RenderSource): Promise<Buffer | null> {
  const url = await presignedGetUrl(source.objectKey, MEDIA_URL_TTL_SECONDS);
  const frameAt = (seek: string) =>
    run(
      "ffmpeg",
      [
        ...FFMPEG_BASE, "-format_whitelist", VIDEO_FORMATS, "-ss", seek, "-i", url,
        "-frames:v", "1", "-vf", "thumbnail=30,scale=640:-2", ...pngToStdout(),
      ],
      { kind: "video" },
    );

  const first = await frameAt("1");
  if (first === null) return null;
  if (first.length > 0) return first;
  const retry = await frameAt("0");
  return retry && retry.length > 0 ? retry : null;
}

/** Embedded cover art, else a waveform of the first ten minutes. */
async function renderAudio(source: RenderSource): Promise<Buffer | null> {
  const url = await presignedGetUrl(source.objectKey, MEDIA_URL_TTL_SECONDS);
  const input = [...FFMPEG_BASE, "-format_whitelist", AUDIO_FORMATS];

  try {
    const cover = await run(
      "ffmpeg",
      [...input, "-i", url, "-map", "0:v:0", "-frames:v", "1", ...pngToStdout()],
      { kind: "audio" },
    );
    if (cover === null) return null;
    if (cover.length > 0) return cover;
  } catch {
    /** No video stream to map: fall through to the waveform. */
  }

  try {
    const wave = await run(
      "ffmpeg",
      [
        ...input, "-t", "600", "-i", url,
        "-filter_complex", "aformat=channel_layouts=mono,showwavespic=s=640x200:colors=#8a8f98",
        "-frames:v", "1", ...pngToStdout(),
      ],
      { kind: "audio" },
    );
    return wave && wave.length > 0 ? wave : null;
  } catch (err) {
    console.warn(`[thumbnails] No waveform for ${source.objectKey}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** More than 2 % NUL or replacement characters: treat as binary. */
export function isBinaryText(text: string): boolean {
  if (text.length === 0) return false;
  let bad = 0;
  for (const ch of text) if (ch === "\u0000" || ch === "�") bad++;
  return bad / text.length > 0.02;
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * The first 40 lines × 80 columns of `text` as a 640×800 "page" SVG. HTML and
 * Markdown appear as source: every line is XML-escaped, never interpreted.
 */
export function textPageSvg(text: string): string {
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .slice(0, TEXT_LINES)
    .map((line) =>
      escapeXml(
        Array.from(
          line
            .replace(/\t/g, "  ")
            /** XML 1.0 forbids most C0 controls: drop them. */
            .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, ""),
        )
          .slice(0, TEXT_COLUMNS)
          .join(""),
      ),
    );
  const tspans = lines.map((l, i) => `<tspan x="24" y="${36 + i * 18.5}">${l}</tspan>`).join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="800" viewBox="0 0 640 800">` +
    `<rect width="640" height="800" fill="#f7f7f5"/>` +
    `<text font-family="DejaVu Sans Mono, monospace" font-size="14" fill="#3b3f45" xml:space="preserve">${tspans}</text>` +
    `</svg>`
  );
}

async function renderText(source: RenderSource): Promise<Buffer | null> {
  if (source.size <= 0) return null;
  const length = Math.min(source.size, TEXT_PREFIX_BYTES);
  const bytes = await collect(await getPartialObjectStream(source.objectKey, 0, length), length);
  const text = new TextDecoder("utf-8").decode(bytes);
  if (isBinaryText(text) || text.trim().length === 0) return null;
  const { default: sharp } = await import("sharp");
  return sharp(Buffer.from(textPageSvg(text)), { density: 96 }).png().toBuffer();
}
