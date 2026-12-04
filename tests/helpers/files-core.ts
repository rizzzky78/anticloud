import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import type { Role } from "@prisma/client";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { getObjectStream, statObject } from "@/lib/storage";

/**
 * Helpers for the file-core integration tests (tests/integration/files/**).
 * Everything here reads or writes the REAL test services; nothing is faked.
 */

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** True when the object exists in the test bucket. */
export async function objectExists(key: string): Promise<boolean> {
  try {
    await statObject(key);
    return true;
  } catch {
    return false;
  }
}

/** Full content of an object in the test bucket. */
export async function readObject(key: string): Promise<Buffer> {
  const stream = await getObjectStream(key);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Full body of a Response as bytes. */
export async function readBytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

/** Load the File row (throws when missing). */
export function fileRow(id: string) {
  return db.file.findUniqueOrThrow({ where: { id } });
}

/** Direct per-user file grant, as the sharing actions would store it. */
export async function grantFile(fileId: string, userId: string, role: Role, expiresAt: Date | null = null) {
  return db.filePermission.upsert({
    where: { fileId_userId: { fileId, userId } },
    update: { role, expiresAt },
    create: { fileId, userId, role, expiresAt },
  });
}

/** Number of audit rows with this action (optionally for one target). */
export function auditCount(action: string, targetId?: string) {
  return db.auditLog.count({ where: { action, ...(targetId ? { targetId } : {}) } });
}

/** Every Redis key matching the glob pattern (SCAN). */
export async function redisKeys(pattern: string): Promise<string[]> {
  const out: string[] = [];
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 200);
    cursor = next;
    out.push(...keys);
  } while (cursor !== "0");
  return out;
}

/** Real PNG bytes rendered by sharp (the same library the worker uses). */
export async function makePng(width = 640, height = 480): Promise<Buffer> {
  const { default: sharp } = await import("sharp");
  return sharp({
    create: { width, height, channels: 3, background: { r: 40, g: 120, b: 200 } },
  })
    .png()
    .toBuffer();
}

/** Minimal valid PDF header (enough for magic-byte sniffing). */
export function pdfBytes(text = "hello"): Buffer {
  return Buffer.from(`%PDF-1.4\n% ${text}\n1 0 obj << >> endobj\ntrailer << >>\n%%EOF\n`);
}

export interface ZipEntry {
  name: string;
  data: Buffer;
}

/**
 * Parse a ZIP archive through its central directory (stored or deflated
 * entries). Enough to assert what the app's archives contain.
 */
export function unzip(buf: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a ZIP archive (no end of central directory)");
  let count = buf.readUInt16LE(eocd + 10);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  // ZIP64 end-of-central-directory locator sits just before the EOCD.
  if (cdOffset === 0xffffffff || count === 0xffff) {
    const loc = eocd - 20;
    if (buf.readUInt32LE(loc) !== 0x07064b50) throw new Error("Broken ZIP64 archive");
    const z64 = Number(buf.readBigUInt64LE(loc + 8));
    count = Number(buf.readBigUInt64LE(z64 + 32));
    cdOffset = Number(buf.readBigUInt64LE(z64 + 48));
  }

  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Broken central directory");
    const method = buf.readUInt16LE(p + 10);
    let compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    let localOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    // ZIP64 extra field (id 0x0001) carries the real sizes/offset.
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e < extraEnd) {
      const id = buf.readUInt16LE(e);
      const len = buf.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (buf.readUInt32LE(p + 24) === 0xffffffff) q += 8;
        if (compSize === 0xffffffff) {
          compSize = Number(buf.readBigUInt64LE(q));
          q += 8;
        }
        if (localOffset === 0xffffffff) localOffset = Number(buf.readBigUInt64LE(q));
      }
      e += 4 + len;
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + compSize);
    entries.push({ name, data: method === 8 ? inflateRawSync(raw) : Buffer.from(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
