/**
 * Reads ZIP, TAR and GZIP archives inside the browser. The archive is a `Blob` already
 * loaded by the page: nothing here talks to a server. Contents are untrusted, so entry
 * paths are cleaned and the unpacked size is capped.
 */
import { ARCHIVE_MAX_BYTES } from "@/lib/preview-kind";

export interface ArchiveEntry {
  /** Clean relative path: `/` separators, no `.`, `..`, drive letters or control characters. */
  path: string;
  /** Unpacked bytes. */
  size: number;
  modified: Date | null;
  /** Reading it needs the archive's password. */
  encrypted: boolean;
  read: (password?: string) => Promise<Blob>;
}

/** An expected failure whose message is written for the user. */
export class ArchiveError extends Error {
  override name = "ArchiveError";
}

const TAR_BLOCK = 512;
/** Largest long-name or PAX record read into memory. */
const TAR_META_MAX = 1024 * 1024;

const damaged = () => new ArchiveError("This archive is damaged or incomplete.");
const tooLarge = () => new ArchiveError("The unpacked content is too large to open in the browser.");

export function cleanEntryPath(raw: string): string {
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter((part) => part && part !== "." && part !== ".." && !/^[a-z]:$/i.test(part))
    .join("/");
}

/** ZIP times start in 1980, and re-zipping an older date would write a wrong one. */
function validDate(date: Date | null | undefined): Date | null {
  return date && date.getFullYear() >= 1980 ? date : null;
}

/** Passes bytes through and reports the running total; throwing in `onTotal` stops the stream. */
export function countBytes(onTotal: (total: number) => void) {
  let total = 0;
  return new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      onTotal(total);
      controller.enqueue(chunk);
    },
  });
}

async function bytesOf(blob: Blob, start: number, end: number) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/** Lists the files of an archive, whose format is taken from its bytes, not its name. */
export async function openArchive(archive: Blob, name: string): Promise<ArchiveEntry[]> {
  const head = await bytesOf(archive, 0, TAR_BLOCK);
  if (head[0] === 0x50 && head[1] === 0x4b) return readZip(archive);
  if (head[0] === 0x1f && head[1] === 0x8b) {
    const inner = await gunzip(archive);
    if (isTarHeader(await bytesOf(inner, 0, TAR_BLOCK))) return readTar(inner);
    const path = cleanEntryPath(name).replace(/\.gz$/i, "") || "file";
    return [{ path, size: inner.size, modified: null, encrypted: false, read: async () => inner }];
  }
  if (isTarHeader(head)) return readTar(archive);
  throw new ArchiveError("This file is not a ZIP, TAR or GZIP archive.");
}

async function readZip(archive: Blob): Promise<ArchiveEntry[]> {
  const zip = await import("@zip.js/zip.js");
  /** The browser's own `DecompressionStream` already works off the page's thread. */
  const options = { useWebWorkers: false };
  const listed = await new zip.ZipReader(new zip.BlobReader(archive), options)
    /** Names are cleaned below, so one odd name does not reject the whole archive. */
    .getEntries({ filenameValidation: "tolerant" })
    .catch((error: unknown) => {
      console.error("[archive] zip directory unreadable:", error);
      throw damaged();
    });

  return listed.flatMap((entry) => {
    const path = cleanEntryPath(entry.filename);
    if (entry.directory || !path) return [];
    const read = async (password?: string) => {
      try {
        return await entry.getData(new zip.BlobWriter(), {
          ...options,
          checkSignature: true,
          ...(password ? { password } : {}),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "";
        if (reason === zip.ERR_ENCRYPTED) throw new ArchiveError("Enter the archive's password first.");
        if (reason === zip.ERR_INVALID_PASSWORD) throw new ArchiveError("The archive password is wrong.");
        if (reason === zip.ERR_UNSUPPORTED_COMPRESSION || reason === zip.ERR_UNSUPPORTED_ENCRYPTION) {
          throw new ArchiveError(`"${path}" uses a ZIP feature that can't be opened in the browser.`);
        }
        console.error("[archive] zip entry unreadable:", error);
        throw new ArchiveError(`"${path}" is damaged and can't be unpacked.`);
      }
    };
    return [{
      path,
      size: entry.uncompressedSize,
      modified: validDate(entry.lastModDate),
      encrypted: entry.encrypted,
      read,
    }];
  });
}

/** Unpacks a GZIP stream, stopping at the size cap so a small file cannot fill the memory. */
async function gunzip(archive: Blob): Promise<Blob> {
  const unpacked = archive
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .pipeThrough(
      countBytes((total) => {
        if (total > ARCHIVE_MAX_BYTES) throw tooLarge();
      }),
    );
  try {
    return await new Response(unpacked).blob();
  } catch (error) {
    throw error instanceof ArchiveError ? error : damaged();
  }
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const field = (header: Uint8Array, start: number, length: number) => {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return text(end < 0 ? bytes : bytes.subarray(0, end));
};

/** A TAR number: octal text, or big-endian binary when the top bit is set (GNU, large files). */
function tarNumber(header: Uint8Array, start: number, length: number): number {
  if (header[start] & 0x80) {
    let value = header[start] & 0x7f;
    for (let i = start + 1; i < start + length; i++) value = value * 256 + header[i];
    return value;
  }
  return parseInt(field(header, start, length).trim() || "0", 8);
}

/** The header checksum is the only mark every TAR flavour shares. */
function isTarHeader(header: Uint8Array): boolean {
  if (header.length < TAR_BLOCK || header[0] === 0) return false;
  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
  return sum === tarNumber(header, 148, 8);
}

/** PAX records: `<length> <key>=<value>\n`, the length counting the whole record in bytes. */
function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at);
    const length = space < 0 ? NaN : Number(text(data.subarray(at, space)));
    if (!Number.isInteger(length) || length <= space - at) break;
    const record = text(data.subarray(space + 1, at + length - 1));
    const equals = record.indexOf("=");
    if (equals > 0) records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

/**
 * ponytail: one small Blob read per entry, fine for tens of thousands of files; read ahead in
 * larger windows if bigger archives list slowly.
 */
async function readTar(tar: Blob): Promise<ArchiveEntry[]> {
  const entries: ArchiveEntry[] = [];
  let longName: string | null = null;
  let pax = new Map<string, string>();
  for (let at = 0; at + TAR_BLOCK <= tar.size; ) {
    const header = await bytesOf(tar, at, at + TAR_BLOCK);
    /** The archive ends with empty blocks. */
    if (header.every((byte) => byte === 0)) break;
    if (!isTarHeader(header)) throw damaged();

    const type = String.fromCharCode(header[156]);
    const isMeta = type === "L" || type === "K" || type === "x" || type === "g";
    const paxSize = isMeta ? undefined : pax.get("size");
    const size = paxSize === undefined ? tarNumber(header, 124, 12) : Number(paxSize);
    const start = at + TAR_BLOCK;
    if (!Number.isSafeInteger(size) || size < 0 || start + size > tar.size) throw damaged();
    at = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

    if (isMeta) {
      if (type !== "L" && type !== "x") continue;
      if (size > TAR_META_MAX) throw damaged();
      const data = await bytesOf(tar, start, start + size);
      if (type === "L") longName = field(data, 0, data.length);
      else pax = paxRecords(data);
      continue;
    }

    /** `ustar\0` headers split long paths; GNU's `ustar ` uses those bytes for other fields. */
    const prefix = field(header, 257, 6) === "ustar" ? field(header, 345, 155) : "";
    const shortName = field(header, 0, 100);
    const path = cleanEntryPath(pax.get("path") ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName));
    const mtime = Number(pax.get("mtime") ?? tarNumber(header, 136, 12));
    longName = null;
    pax = new Map();
    /** Regular files only: folders come from the paths, and links have no content. */
    if ((type !== "0" && type !== "\0" && type !== "7") || !path || shortName.endsWith("/")) continue;
    entries.push({
      path,
      size,
      modified: validDate(new Date(mtime * 1000)),
      encrypted: false,
      read: async () => tar.slice(start, start + size),
    });
  }
  return entries;
}

export interface ArchiveFolder {
  /** Direct subfolders with every entry below them. */
  folders: { name: string; entries: ArchiveEntry[] }[];
  files: { name: string; entry: ArchiveEntry }[];
}

/** What one folder of the archive holds, by name; `folder` is `""` for the top level. */
export function listFolder(entries: ArchiveEntry[], folder: string): ArchiveFolder {
  const prefix = folder ? `${folder}/` : "";
  const folders = new Map<string, ArchiveEntry[]>();
  const files: ArchiveFolder["files"] = [];
  for (const entry of entries) {
    if (!entry.path.startsWith(prefix)) continue;
    const rest = entry.path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      files.push({ name: rest, entry });
      continue;
    }
    const name = rest.slice(0, slash);
    const inside = folders.get(name);
    if (inside) inside.push(entry);
    else folders.set(name, [entry]);
  }
  const { compare } = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  return {
    folders: [...folders].map(([name, inside]) => ({ name, entries: inside })).sort((a, b) => compare(a.name, b.name)),
    files: files.sort((a, b) => compare(a.name, b.name)),
  };
}
