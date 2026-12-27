/**
 * seed.ts — production-like demo data for a fresh anticloud deployment.
 *
 * Builds a fictional company ("Northwind Labs") that exercises every feature:
 * system roles (SUPERADMIN / ADMIN / VIEWER / GUEST), a disabled account, a
 * 2FA-enabled account, storage quotas, groups with managers, owned
 * folders with user / group / expiring shares, ~50 files of every kind (photos,
 * high-res images, AVIF, GIF, SVG, video, audio, PDF, Office, OpenDocument,
 * EPUB, fonts, 3D, archives, source code, CSV/JSON/YAML, a large log), version
 * history, tags, versioned notes, mentions, stars, direct and group grants
 * (some expiring or expired), every share-link kind and state with an access
 * log, duplicates, trash, TTL expiry, read-only / mention-restricted /
 * password-protected / public / unowned files, permanent URL tokens,
 * notifications, a 30-day audit trail and historical background job rows.
 *
 * Media are real open-licensed files fetched once into `.seed-cache/`
 * (Unsplash photos via picsum.photos, Wikimedia Commons, samplelib, arXiv,
 * NIST, Project Gutenberg, Apache POI test data, Khronos glTF samples, GitHub
 * source archives). A source that cannot be fetched is skipped with a warning,
 * together with the files built from it.
 *
 * Objects are written with Bun's built-in S3 client to MINIO_BUCKET, which must
 * already exist: start anticloud-api once first (it creates the bucket at boot).
 * Accounts get no avatar (`user.image` stays null): avatars come from real
 * uploads, which the Rust API converts to WebP.
 *
 * Accounts are created through Better-Auth (same hashing as sign-in). All demo
 * accounts share one password: SEED_PASSWORD if set (12+ chars), otherwise a
 * random one. The credentials and share-link URLs are printed and written to
 * `.seed-cache/credentials.txt` (gitignored).
 *
 * Usage:
 *   bun run scripts/seed.ts            # refuses to touch a database with users
 *   bun run scripts/seed.ts --reset    # WIPES every table, the bucket and the
 *                                      # Redis DB, then seeds
 *
 * Afterwards, queue the derived work with the Rust CLI (it owns the job queue):
 *   anticloud-cli backfill scans        # only when CLAMAV_HOST is set
 *   anticloud-cli backfill thumbnails
 */

import { createHash, createHmac, randomBytes, randomUUID, scrypt } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Prisma, type JobStatus, type JobType, type Role, type ShareAccessEvent } from "@prisma/client";
import { z } from "zod";
import { auth } from "../lib/auth";
import { db } from "../lib/db";
import { env } from "../lib/env";
import { redis } from "../lib/redis";
import { PASSWORD_MIN_LENGTH } from "../lib/password-policy";

const RESET = process.argv.includes("--reset");

/**
 * The part of Bun's built-in S3 client this script uses (Bun 1.2+). Declared here because the
 * repository has no @types/bun, and the script must not add a dependency.
 */
interface BunS3Client {
  write(key: string, data: Buffer, options?: { type?: string }): Promise<number>;
  list(input?: { maxKeys?: number; continuationToken?: string }): Promise<{
    contents?: { key: string }[];
    isTruncated?: boolean;
    nextContinuationToken?: string;
  }>;
  delete(key: string): Promise<void>;
}
declare const Bun: {
  S3Client: new (options: {
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
    endpoint: string;
    region?: string;
    virtualHostedStyle?: boolean;
  }) => BunS3Client;
};

/**
 * Settings only the Rust services read (`backend/crates/core/src/config.rs`), so `lib/env.ts` does
 * not know them. Same names, defaults and boolean spellings as there.
 */
const backendEnv = z
  .object({
    MINIO_ENDPOINT: z.string().min(1),
    MINIO_PORT: z.coerce.number().int().min(1).max(65535),
    MINIO_ACCESS_KEY: z.string().min(1),
    MINIO_SECRET_KEY: z.string().min(1),
    MINIO_BUCKET: z.string().min(1),
    MINIO_USE_SSL: z.stringbool().default(false),
    MINIO_REGION: z.string().min(1).optional(),
    MINIO_PATH_STYLE: z.stringbool().optional(),
    CLAMAV_HOST: z.string().optional(),
  })
  .parse(process.env);

/** MinIO / S3 bucket of the deployment, with the same settings the Rust API reads. */
const s3 = new Bun.S3Client({
  accessKeyId: backendEnv.MINIO_ACCESS_KEY,
  secretAccessKey: backendEnv.MINIO_SECRET_KEY,
  bucket: backendEnv.MINIO_BUCKET,
  endpoint: `${backendEnv.MINIO_USE_SSL ? "https" : "http"}://${backendEnv.MINIO_ENDPOINT}:${backendEnv.MINIO_PORT}`,
  ...(backendEnv.MINIO_REGION ? { region: backendEnv.MINIO_REGION } : {}),
  virtualHostedStyle: backendEnv.MINIO_PATH_STYLE === false,
});

/** Every object key in the bucket; fails with a clear message when the bucket is missing. */
async function listKeys(): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await s3.list({ maxKeys: 1000, continuationToken }).catch((err: unknown) => {
      fail(
        `bucket "${backendEnv.MINIO_BUCKET}" is not reachable (${err instanceof Error ? err.message : String(err)}). ` +
          "Start anticloud-api once so it creates the bucket, then re-run the seed.",
      );
    });
    for (const obj of page.contents ?? []) keys.push(obj.key);
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

/** `files/<yyyy>/<mm>/<dd>/<uuid>`, the object key layout of uploads (RUST_MIGRATION.md §6). */
function buildObjectKey(date: Date): { key: string; id: string } {
  const id = randomUUID();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  return { key: `files/${date.getUTCFullYear()}/${mm}/${dd}/${id}`, id };
}

async function putObject(key: string, data: Buffer, mime: string): Promise<void> {
  await s3.write(key, data, { type: mime });
}

/**
 * Share-link and file-password crypto, byte-compatible with the Rust API (§6): the URL token is
 * HMAC-SHA256(BETTER_AUTH_SECRET, "share-token:" + nonce) in base64url, the stored token its
 * SHA-256 hex, and passwords `scrypt:<salt b64url>:<key b64url>` (Node defaults, 32-byte key).
 */
const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

function tokenFromNonce(nonce: string): string {
  return createHmac("sha256", env.BETTER_AUTH_SECRET).update(`share-token:${nonce}`).digest("base64url");
}

function mintShareToken(): { tokenNonce: string; token: string } {
  const tokenNonce = randomBytes(24).toString("base64url");
  return { tokenNonce, token: createHash("sha256").update(tokenFromNonce(tokenNonce)).digest("hex") };
}

async function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32);
  return `scrypt:${salt.toString("base64url")}:${hash.toString("base64url")}`;
}

/** Access-log IP coarsened to its /24 (IPv4) or /48 (IPv6), as the share routes store it. */
function coarseIp(raw: string | null | undefined): string | null {
  const ip = raw?.trim();
  if (!ip) return null;
  const v4 = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/i.exec(ip);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (ip.includes(":")) {
    const groups = ip.split("::")[0].split(":").filter(Boolean).slice(0, 3);
    return `${groups.join(":") || "0"}::/48`;
  }
  return null;
}

/** Access-log user agent reduced to browser and OS, as the share routes store it. */
function coarseUserAgent(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const browser =
    /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari"
    : /curl|wget|python|bot|spider|crawl/i.test(ua) ? "Bot / script"
    : "Other";
  const os =
    /Android/.test(ua) ? "Android"
    : /iPhone|iPad|iPod/.test(ua) ? "iOS"
    : /Windows/.test(ua) ? "Windows"
    : /Mac OS X|Macintosh/.test(ua) ? "macOS"
    : /Linux/.test(ua) ? "Linux"
    : null;
  return os ? `${browser} on ${os}` : browser;
}

const CACHE_DIR = path.join(process.cwd(), ".seed-cache");
const ASSET_DIR = path.join(CACHE_DIR, "assets");
const NOW = Date.now();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;

// ─── Deterministic randomness (stable data across runs) ──────────────────────

let rngState = 0x5eed;
function rand(): number {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];

/** `days` ago at a working-hours time of day. */
function ago(days: number, hour = int(8, 18), minute = int(0, 59)): Date {
  const d = new Date(NOW - days * DAY);
  d.setHours(hour, minute, int(0, 59), 0);
  return d.getTime() > NOW ? new Date(NOW - int(5, 90) * 60_000) : d;
}
const inFuture = (ms: number) => new Date(NOW + ms);

// ─── Remote assets ───────────────────────────────────────────────────────────

const ASSETS = {
  // Photos (Unsplash, served by picsum.photos).
  mountains: "https://picsum.photos/id/1015/2400/1600.jpg",
  mountainsDraft: "https://picsum.photos/id/1018/2400/1600.jpg",
  lake: "https://picsum.photos/id/1039/1920/1280.webp",
  puppy: "https://picsum.photos/id/237/1200/800.jpg",
  forest: "https://picsum.photos/id/1043/1600/1067.jpg",
  coast: "https://picsum.photos/id/1016/1600/1067.jpg",
  laptop: "https://picsum.photos/id/0/1600/1067.jpg",
  desk: "https://picsum.photos/id/180/1600/1067.jpg",
  city: "https://picsum.photos/id/1067/1600/1067.jpg",
  wristband: "https://picsum.photos/id/1080/1200/800.jpg",
  oldLogo: "https://picsum.photos/id/1062/800/800.webp",
  // Wikimedia Commons / format samples.
  pngAlpha: "https://upload.wikimedia.org/wikipedia/commons/4/47/PNG_transparency_demonstration_1.png",
  earthGif: "https://upload.wikimedia.org/wikipedia/commons/2/2c/Rotating_earth_%28large%29.gif",
  svgLogo: "https://upload.wikimedia.org/wikipedia/commons/0/02/SVG_logo.svg",
  hiresJpg: "https://upload.wikimedia.org/wikipedia/commons/2/28/JPG_Test.jpg",
  avif: "https://raw.githubusercontent.com/link-u/avif-sample-images/master/kimono.avif",
  // Video / audio.
  bunny: "https://www.w3schools.com/html/mov_bbb.mp4",
  mp4: "https://download.samplelib.com/mp4/sample-5s.mp4",
  webm: "https://upload.wikimedia.org/wikipedia/commons/2/22/Volcano_Lava_Sample.webm",
  mp3: "https://download.samplelib.com/mp3/sample-6s.mp3",
  ogg: "https://upload.wikimedia.org/wikipedia/commons/c/c8/Example.ogg",
  wav: "https://download.samplelib.com/wav/sample-3s.wav",
  // Documents.
  attention: "https://arxiv.org/pdf/1706.03762",
  nist: "https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-63b.pdf",
  dummyPdf: "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf",
  xlsx: "https://github.com/apache/poi/raw/trunk/test-data/spreadsheet/SampleSS.xlsx",
  docx: "https://github.com/apache/poi/raw/trunk/test-data/document/SampleDoc.docx",
  pptx: "https://github.com/apache/poi/raw/trunk/test-data/slideshow/SampleShow.pptx",
  odt: "https://filesamples.com/samples/document/odt/sample1.odt",
  epub: "https://www.gutenberg.org/ebooks/1342.epub.noimages",
  // Other binaries.
  glb: "https://github.com/KhronosGroup/glTF-Sample-Assets/raw/main/Models/Duck/glTF-Binary/Duck.glb",
  font: "https://github.com/JetBrains/JetBrainsMono/raw/master/fonts/ttf/JetBrainsMono-Regular.ttf",
  zip: "https://codeload.github.com/sindresorhus/is/zip/refs/heads/main",
  tgz: "https://codeload.github.com/sindresorhus/slugify/tar.gz/refs/heads/main",
  gitignore: "https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore",
} as const;
type AssetKey = keyof typeof ASSETS;

const assetData = new Map<string, Buffer>();

async function fetchToCache(name: string, url: string): Promise<void> {
  const file = path.join(ASSET_DIR, name);
  if (existsSync(file)) {
    assetData.set(name, await readFile(file));
    return;
  }
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (anticloud-seed)" },
      redirect: "follow",
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) throw new Error("empty body");
    await writeFile(file, buf);
    assetData.set(name, buf);
    console.log(`  ↓ ${name} (${(buf.length / 1024).toFixed(0)} KiB)`);
  } catch (err) {
    console.warn(`  ⚠ skipped ${name}: ${err instanceof Error ? err.message : err}`);
  }
}

async function downloadAll(jobs: [string, string][]) {
  await mkdir(ASSET_DIR, { recursive: true });
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) await fetchToCache(next[0], next[1]);
    }),
  );
}

const asset = (key: AssetKey) => assetData.get(key) ?? null;

// ─── Users ───────────────────────────────────────────────────────────────────

type UserKey =
  | "raka" | "sinta" | "marcus" | "nadia" | "yuki" | "dimas" | "putri" | "alex" | "lina" | "oliver";

interface UserSpec {
  key: UserKey;
  name: string;
  username: string;
  role: Role;
  joinedDaysAgo: number;
  quotaMiB?: number; // 0 = unlimited
  disabled?: string;
}

const USERS: UserSpec[] = [
  { key: "raka", name: "Raka Pratama", username: "raka", role: "SUPERADMIN", joinedDaysAgo: 420 },
  { key: "sinta", name: "Sinta Dewi", username: "sinta.dewi", role: "ADMIN", joinedDaysAgo: 400 },
  { key: "marcus", name: "Marcus Lee", username: "marcus.lee", role: "ADMIN", joinedDaysAgo: 380 },
  { key: "nadia", name: "Nadia Rahman", username: "nadia.rahman", role: "VIEWER", joinedDaysAgo: 300, quotaMiB: 2048 },
  { key: "yuki", name: "Yuki Tanaka", username: "yuki.tanaka", role: "VIEWER", joinedDaysAgo: 280, quotaMiB: 0 },
  { key: "dimas", name: "Dimas Saputra", username: "dimas.saputra", role: "VIEWER", joinedDaysAgo: 250 },
  { key: "putri", name: "Putri Ayu", username: "putri.ayu", role: "VIEWER", joinedDaysAgo: 200, quotaMiB: 4 },
  { key: "alex", name: "Alex Morgan", username: "alex.morgan", role: "VIEWER", joinedDaysAgo: 90 },
  { key: "lina", name: "Lina Chen", username: "lina.chen", role: "GUEST", joinedDaysAgo: 21 },
  {
    key: "oliver", name: "Oliver Grant", username: "oliver.grant", role: "VIEWER", joinedDaysAgo: 340,
    disabled: "Left the company; account offboarded by IT.",
  },
];

const EMAIL_DOMAIN = "northwind.example";
const users = {} as Record<UserKey, { id: string; name: string; username: string }>;
const uid = (k: UserKey) => users[k].id;

function resolvePassword(): string {
  const fromEnv = process.env.SEED_PASSWORD;
  if (fromEnv) {
    if (fromEnv.length < PASSWORD_MIN_LENGTH) fail(`SEED_PASSWORD must be at least ${PASSWORD_MIN_LENGTH} characters`);
    return fromEnv;
  }
  return `Nw-${randomBytes(9).toString("base64url")}-26`;
}

// ─── Audit / notification helpers ────────────────────────────────────────────

const OFFICE_IPS = ["10.20.4.17", "10.20.4.33", "10.20.5.102", "10.20.6.58", "172.16.8.21", "172.16.8.40"];
const auditRows: Prisma.AuditLogCreateManyInput[] = [];
const notificationRows: Prisma.NotificationCreateManyInput[] = [];

function audit(
  actor: UserKey | null,
  action: string,
  at: Date,
  target?: { type: string; id: string } | null,
  metadata: Prisma.InputJsonValue = {},
) {
  auditRows.push({
    actorId: actor ? uid(actor) : null,
    action,
    targetType: target?.type ?? null,
    targetId: target?.id ?? null,
    ip: actor ? pick(OFFICE_IPS) : null,
    metadata,
    createdAt: at,
  });
}

function notifyAt(
  to: UserKey,
  type: "MENTION" | "SHARE" | "GROUP" | "FILE_UPDATE" | "NOTE" | "JOB",
  message: string,
  at: Date,
  fileId: string | null = null,
) {
  // Older notifications are mostly read; the last few days stay unread.
  const read = at.getTime() < NOW - 3 * DAY ? rand() < 0.85 : rand() < 0.2;
  notificationRows.push({
    userId: uid(to),
    type,
    message: message.slice(0, 500),
    fileId,
    createdAt: at,
    readAt: read ? new Date(Math.min(NOW, at.getTime() + int(10, 600) * 60_000)) : null,
  });
}

// ─── Folders ─────────────────────────────────────────────────────────────────

const folders = new Map<string, string>();

async function addFolder(p: string, owner: UserKey, at: Date) {
  const name = p.split("/").filter(Boolean).pop()!;
  const row = await db.folder.create({ data: { path: p, name, ownerId: uid(owner), createdAt: at } });
  folders.set(p, row.id);
  audit(owner, "folder.create", at, { type: "folder", id: row.id }, { path: p });
}

const SHARE_LABEL: Record<string, string> = { VIEWER: "Viewer", EDITOR: "Editor", ADMIN: "Manager" };

async function shareFolder(
  p: string,
  by: UserKey,
  to: { user?: UserKey; group?: string },
  role: Role,
  at: Date,
  expiresAt: Date | null = null,
) {
  const folderId = folders.get(p)!;
  await db.folderPermission.create({
    data: {
      folderId,
      userId: to.user ? uid(to.user) : null,
      groupId: to.group ? groups[to.group] : null,
      role,
      expiresAt,
      grantedById: uid(by),
      createdAt: at,
    },
  });
  const name = p.split("/").pop();
  const recipients = to.user ? [to.user] : (groupMembers[to.group!] ?? []);
  for (const r of recipients) {
    if (r !== by) {
      notifyAt(r, "SHARE", `${users[by].name} shared the folder "${name}" with ${to.user ? "you" : to.group} as ${SHARE_LABEL[role]}.`, at);
    }
  }
  audit(by, "folder.share", at, { type: "folder", id: folderId }, {
    path: p, role, userId: to.user ? uid(to.user) : null, groupId: to.group ? groups[to.group] : null,
    expiresAt: expiresAt?.toISOString() ?? null,
  });
}

// ─── Files ───────────────────────────────────────────────────────────────────

interface SeedFile {
  id: string;
  name: string;
  owner: UserKey | null;
  version: number;
  objectKey: string;
  mimeType: string;
  size: number;
  sha256: string;
  contentUpdatedAt: Date;
  uploader: UserKey | null;
}

const files: Record<string, SeedFile> = {};
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

interface FileSpec {
  ref: string;
  owner: UserKey | null;
  name: string;
  folder: string;
  data: Buffer | string | null;
  mime: string;
  at: Date;
  visibility?: "PUBLIC" | "PRIVATE";
  password?: string;
  expiresAt?: Date;
  readOnly?: boolean;
  mentionRestricted?: boolean;
  deletedAt?: Date;
  permanentUrl?: boolean;
}

async function addFile(spec: FileSpec): Promise<SeedFile | null> {
  if (spec.data === null) return null;
  const data = typeof spec.data === "string" ? Buffer.from(spec.data, "utf8") : spec.data;
  const { key, id } = buildObjectKey(spec.at);
  await putObject(key, data, spec.mime);
  const hash = sha256(data);
  await db.file.create({
    data: {
      id,
      ownerId: spec.owner ? uid(spec.owner) : null,
      contentUploadedById: spec.owner ? uid(spec.owner) : null,
      contentUpdatedAt: spec.at,
      displayName: spec.name,
      folderPath: spec.folder,
      objectKey: key,
      mimeType: spec.mime,
      size: BigInt(data.length),
      sha256: hash,
      /** Never scanned: `anticloud-cli backfill scans` queues it when scanning is on. */
      scanStatus: null,
      visibility: spec.visibility ?? "PRIVATE",
      isReadOnly: spec.readOnly ?? false,
      isMentionRestricted: spec.mentionRestricted ?? false,
      accessPasswordHash: spec.password ? await hashSharePassword(spec.password) : null,
      permanentUrlToken: spec.permanentUrl ? randomBytes(24).toString("base64url") : null,
      expiresAt: spec.expiresAt ?? null,
      deletedAt: spec.deletedAt ?? null,
      createdAt: spec.at,
      updatedAt: spec.deletedAt ?? spec.at,
    },
  });
  const file: SeedFile = {
    id, name: spec.name, owner: spec.owner, version: 1, objectKey: key, mimeType: spec.mime,
    size: data.length, sha256: hash, contentUpdatedAt: spec.at, uploader: spec.owner,
  };
  files[spec.ref] = file;
  if (spec.owner) {
    audit(spec.owner, "file.upload", spec.at, { type: "file", id }, {
      displayName: spec.name, mimeType: spec.mime, size: String(data.length), folderPath: spec.folder,
      visibility: spec.visibility ?? "PRIVATE", passwordProtected: !!spec.password,
      expiresAt: spec.expiresAt?.toISOString() ?? null,
    });
    if (spec.permanentUrl) audit(spec.owner, "file.generate_token", new Date(spec.at.getTime() + HOUR), { type: "file", id });
    if (spec.readOnly) audit(spec.owner, "file.set_readonly", new Date(spec.at.getTime() + 2 * HOUR), { type: "file", id }, { isReadOnly: true });
    if (spec.mentionRestricted) {
      audit(spec.owner, "file.set_mention_restricted", new Date(spec.at.getTime() + 2 * HOUR), { type: "file", id }, { isMentionRestricted: true });
    }
    if (spec.deletedAt) audit(spec.owner, "file.soft_delete", spec.deletedAt, { type: "file", id }, { displayName: spec.name });
  }
  return file;
}

/** Replace a file's content, snapshotting the outgoing binary as a version. */
async function revise(ref: string, data: Buffer | string | null, by: UserKey, at: Date, mime?: string) {
  const file = files[ref];
  if (!file || data === null) return;
  const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const { key } = buildObjectKey(at);
  const newMime = mime ?? file.mimeType;
  await putObject(key, buf, newMime);
  await db.fileVersion.create({
    data: {
      fileId: file.id,
      version: file.version,
      objectKey: file.objectKey,
      mimeType: file.mimeType,
      size: BigInt(file.size),
      sha256: file.sha256,
      scanStatus: null,
      uploadedById: file.uploader ? uid(file.uploader) : null,
      uploadedAt: file.contentUpdatedAt,
      createdAt: at,
    },
  });
  const hash = sha256(buf);
  await db.file.update({
    where: { id: file.id },
    data: {
      objectKey: key, mimeType: newMime, size: BigInt(buf.length), sha256: hash, version: file.version + 1,
      scanStatus: null,
      contentUploadedById: uid(by), contentUpdatedAt: at, updatedAt: at,
    },
  });
  Object.assign(file, {
    version: file.version + 1, objectKey: key, mimeType: newMime, size: buf.length, sha256: hash,
    contentUpdatedAt: at, uploader: by,
  });
  audit(by, "file.replace", at, { type: "file", id: file.id }, { version: file.version, size: String(buf.length) });
  if (file.owner && file.owner !== by) {
    notifyAt(file.owner, "FILE_UPDATE", `${users[by].name} uploaded a new version of "${file.name}".`, at, file.id);
  }
}

// ─── Generated text content ──────────────────────────────────────────────────

const REGIONS = ["Jakarta", "Surabaya", "Singapore", "Kuala Lumpur", "Tokyo", "Sydney"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov"];

function revenueCsv(months: number, adjust = 1): string {
  const lines = ["month,region,new_customers,churned,mrr_usd,arr_usd"];
  for (let m = 0; m < months; m++) {
    for (const region of REGIONS) {
      const base = 18_000 + REGIONS.indexOf(region) * 6_500 + m * 1_150;
      const mrr = Math.round(base * adjust * (0.92 + rand() * 0.16));
      lines.push(`2026-${String(m + 1).padStart(2, "0")},${region},${int(12, 64)},${int(1, 9)},${mrr},${mrr * 12}`);
    }
  }
  return lines.join("\n") + "\n";
}

function expensesCsv(): string {
  const cats = ["Cloud hosting", "SaaS licences", "Travel", "Hardware", "Office", "Training", "Contractors"];
  const lines = ["date,category,vendor,amount_usd,approved_by,receipt"];
  for (let i = 0; i < 160; i++) {
    const d = new Date(NOW - int(1, 120) * DAY).toISOString().slice(0, 10);
    const cat = pick(cats);
    const vendor = pick(["AWS", "Hetzner", "GitHub", "Figma", "Garuda Indonesia", "Dell", "IKEA", "Coursera", "Upwork", "Slack"]);
    lines.push(`${d},${cat},${vendor},${(rand() * 2400 + 15).toFixed(2)},${pick(["sinta.dewi", "raka", "marcus.lee"])},R-${int(10000, 99999)}`);
  }
  return lines.join("\n") + "\n";
}

function accessLog(lines: number): string {
  const paths = ["/", "/files", "/api/files/upload", "/search?q=budget", "/api/notifications/stream", "/shared", "/starred",
    "/s/preview", "/api/files/p/download", "/settings", "/admin/audit", "/_next/static/chunks/app.js"];
  const agents = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
    "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
    "curl/8.9.1",
  ];
  const out: string[] = [];
  let t = NOW - 30 * DAY;
  for (let i = 0; i < lines; i++) {
    t += int(20, 90) * 1000;
    const status = rand() < 0.93 ? 200 : pick([301, 304, 401, 403, 404, 429, 500]);
    const ts = new Date(t).toUTCString().replace("GMT", "+0000");
    out.push(`${pick(OFFICE_IPS)} - - [${ts}] "${pick(["GET", "GET", "GET", "POST"])} ${pick(paths)} HTTP/1.1" ${status} ${int(180, 98000)} "-" "${pick(agents)}" rt=${(rand() * 0.8).toFixed(3)}`);
  }
  return out.join("\n") + "\n";
}

const HANDBOOK_V1 = `# Northwind Labs — Employee Handbook

_Version 1 · Draft for leadership review_

## 1. Who we are
Northwind Labs builds data tooling for logistics teams across Southeast Asia.
We are a remote-first company with hubs in Jakarta and Singapore.

## 2. Working hours
Core collaboration hours are 10:00–15:00 (UTC+7). Outside those hours, work
when you are most productive and keep your calendar up to date.

## 3. Equipment
Every employee receives a laptop and a one-off home-office budget of USD 600.
`;

const HANDBOOK_V2 = `${HANDBOOK_V1}
## 4. Leave
- 20 days of paid annual leave, plus public holidays of your home country.
- 10 days of paid sick leave; a doctor's note is needed after 3 consecutive days.
- Parental leave: 16 weeks for the primary carer, 6 weeks for the secondary carer.

## 5. Security basics
Turn on two-factor authentication for Anticloud and every SaaS tool you use.
Never share files containing customer data through public links.
`;

const HANDBOOK_V3 = `${HANDBOOK_V2.replace("_Version 1 · Draft for leadership review_", "_Version 3 · Approved 2026-11-02_")}
## 6. Expenses
Submit receipts within 30 days through the Finance folder in Anticloud
(\`/Finance/Expenses\`). Expenses above USD 500 need pre-approval from your lead.

## 7. Offboarding
IT disables accounts on the last working day. Transfer ownership of shared
files to your lead before leaving.
`;

const SYSTEM_DESIGN_V1 = `# Ingestion Pipeline — System Design

## Context
Carrier status feeds arrive as CSV over SFTP and as webhooks. We normalise them
into a single \`shipment_event\` stream.

## Components
1. **Edge collector** (Go) — receives webhooks, validates HMAC signatures.
2. **Queue** — Redis streams, one stream per tenant.
3. **Normaliser** (TypeScript) — maps carrier codes to canonical states.
4. **Store** — PostgreSQL 17, partitioned by month.

## Open questions
- Do we need exactly-once delivery, or is idempotent upsert enough?
`;

const SYSTEM_DESIGN_V2 = `${SYSTEM_DESIGN_V1.replace(
  "## Open questions\n- Do we need exactly-once delivery, or is idempotent upsert enough?\n",
  `## Decisions
- Idempotent upsert keyed on \`(carrier, tracking_no, event_code, occurred_at)\`.
- Back-pressure: collectors return 429 once a tenant stream exceeds 50k entries.

## Capacity
| Metric | Today | 12-month target |
|---|---|---|
| Events / day | 4.2 M | 15 M |
| P95 ingest latency | 1.8 s | < 1 s |
| Storage growth | 38 GB / month | 120 GB / month |
`,
)}`;

const COMPOSE_YML = `services:
  collector:
    image: ghcr.io/northwind/collector:1.14.2
    environment:
      REDIS_URL: redis://queue:6379
    ports: ["8080:8080"]
    depends_on: [queue]
  normaliser:
    image: ghcr.io/northwind/normaliser:2.3.0
    environment:
      DATABASE_URL: \${DATABASE_URL}
      REDIS_URL: redis://queue:6379
    deploy:
      replicas: 3
  queue:
    image: redis:7.4-alpine
    command: ["redis-server", "--appendonly", "yes"]
`;

const SCHEMA_SQL = `-- shipment_event: canonical carrier events, partitioned by month.
CREATE TABLE shipment_event (
  id            BIGSERIAL,
  tenant_id     UUID        NOT NULL,
  carrier       TEXT        NOT NULL,
  tracking_no   TEXT        NOT NULL,
  event_code    TEXT        NOT NULL,
  occurred_at   TIMESTAMPTZ NOT NULL,
  payload       JSONB       NOT NULL DEFAULT '{}',
  PRIMARY KEY (id, occurred_at),
  UNIQUE (carrier, tracking_no, event_code, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE shipment_event_2026_11 PARTITION OF shipment_event
  FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
CREATE TABLE shipment_event_2026_12 PARTITION OF shipment_event
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

CREATE INDEX ON shipment_event (tenant_id, occurred_at DESC);
`;

const OPENAPI_JSON = JSON.stringify(
  {
    openapi: "3.1.0",
    info: { title: "Northwind Tracking API", version: "2.3.0" },
    servers: [{ url: "https://api.northwind.example/v2" }],
    paths: {
      "/shipments/{trackingNo}": {
        get: {
          summary: "Get a shipment with its latest events",
          parameters: [{ name: "trackingNo", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Shipment" }, "404": { description: "Unknown tracking number" } },
        },
      },
      "/webhooks/carriers/{carrier}": {
        post: { summary: "Receive a carrier status webhook", responses: { "202": { description: "Queued" } } },
      },
    },
  },
  null,
  2,
);

const NORMALISER_TS = `import { z } from "zod";

/** Carrier status codes mapped to our canonical shipment states. */
const STATE_MAP: Record<string, Record<string, ShipmentState>> = {
  jne: { OP: "picked_up", IP: "in_transit", DL: "delivered", RT: "returned" },
  sicepat: { PICKREQ: "pending", PICK: "picked_up", OTW: "in_transit", DELIVERED: "delivered" },
};

export type ShipmentState = "pending" | "picked_up" | "in_transit" | "delivered" | "returned";

const eventSchema = z.object({
  carrier: z.string(),
  trackingNo: z.string().min(6),
  code: z.string(),
  occurredAt: z.iso.datetime(),
});

export function normalise(raw: unknown) {
  const e = eventSchema.parse(raw);
  const state = STATE_MAP[e.carrier]?.[e.code];
  if (!state) throw new Error(\`Unknown code \${e.code} for carrier \${e.carrier}\`);
  return { ...e, state };
}
`;

const FORECAST_PY = `"""Monthly recurring revenue forecast (Holt linear trend)."""
import csv
from collections import defaultdict


def load(path: str) -> dict[str, float]:
    totals: dict[str, float] = defaultdict(float)
    with open(path, newline="") as fh:
        for row in csv.DictReader(fh):
            totals[row["month"]] += float(row["mrr_usd"])
    return dict(sorted(totals.items()))


def holt(series: list[float], alpha: float = 0.6, beta: float = 0.3, horizon: int = 3) -> list[float]:
    level, trend = series[0], series[1] - series[0]
    for value in series[1:]:
        prev = level
        level = alpha * value + (1 - alpha) * (level + trend)
        trend = beta * (level - prev) + (1 - beta) * trend
    return [level + (i + 1) * trend for i in range(horizon)]


if __name__ == "__main__":
    data = load("Revenue by Region 2026.csv")
    print("Next quarter:", [round(v) for v in holt(list(data.values()))])
`;

const DEPLOY_SH = `#!/usr/bin/env bash
# Roll out a tagged release to the staging cluster.
set -euo pipefail
TAG="\${1:?usage: deploy.sh <tag>}"
kubectl -n staging set image deploy/normaliser normaliser=ghcr.io/northwind/normaliser:"$TAG"
kubectl -n staging rollout status deploy/normaliser --timeout=180s
echo "Deployed $TAG to staging"
`;

const NEWSLETTER_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Northwind Monthly — November 2026</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 640px; margin: auto">
  <h1>Northwind Monthly</h1>
  <p><strong>November 2026</strong> · Internal newsletter</p>
  <h2>Shipped this month</h2>
  <ul>
    <li>Tracking API v2.3 with webhook retries</li>
    <li>New carrier integrations: SiCepat and Ninja Xpress</li>
  </ul>
  <h2>Welcome aboard</h2>
  <p>Please welcome Alex Morgan (Platform) and Lina Chen, who joins us as our external auditor for Q4.</p>
</body>
</html>
`;

const WELCOME_MD = `# Welcome to Anticloud 👋

Anticloud is Northwind Labs' self-hosted file platform.

- **Files** — upload, organise in folders, preview images, video, audio, PDFs and code.
- **Sharing** — share with people, groups or whole folders; create links with
  passwords, expiry dates and download limits.
- **History** — every replaced file keeps its previous versions.
- **Trash** — deleted files stay recoverable for 30 days.

Questions? Ask in #it-help or mention @raka on a file.
`;

const REVIEW_GUIDE_MD = `# Performance Review Guidelines — H2 2026

Confidential to people managers.

1. Self-review due **2026-12-12**.
2. Calibration sessions per department in the week of 2026-12-15.
3. Ratings: _Exceeds_, _Meets_, _Developing_. Avoid forced distribution.
4. Compensation changes are communicated in January.
`;

const TODO_MD = `# This week

- [x] Fix flaky webhook retry test
- [x] Review Alex's PR on partition pruning
- [ ] Write ADR for idempotent upserts
- [ ] Load-test collector at 2k req/s
- [ ] Update on-call runbook
`;

const MINUTES_TXT = `Weekly sync — Platform team
Date: ${new Date(NOW - 6 * DAY).toISOString().slice(0, 10)}
Attendees: Marcus, Dimas, Alex

1. Ingestion latency regressed to 2.4 s P95 after the 2.2 release. Dimas investigating.
2. Partition maintenance job to move from cron to the worker queue.
3. Alex to own the staging cluster upgrade (k8s 1.31).

Action items
- Dimas: profile normaliser hot path by Friday.
- Alex: draft upgrade plan.
`;

const VPN_TXT = `Temporary VPN profile for the on-site audit.
Server: vpn.northwind.example (WireGuard)
Profile valid until the end of the audit week; it is revoked automatically.
Ask IT (@sinta.dewi) for the key file in person.
`;

const LEGACY_TXT = `Legacy build notes (Jenkins era)

The old monolith was built with Maven 3.6 on Jenkins agent "build-02".
Artifacts were pushed to Nexus at nexus.internal:8081 (decommissioned 2025-06).
Kept for reference only — see /Engineering/Releases for current builds.
`;

const CONFIG_YAML = `# Feature flags for the customer portal (staging)
flags:
  new_tracking_timeline: true
  bulk_label_printing: false
  carrier_rate_compare:
    enabled: true
    rollout_percent: 25
limits:
  api_requests_per_minute: 600
  max_upload_mb: 50
`;

const LAUNCH_BRIEF_MD = `# Q4 Launch — Campaign Brief

**Goal:** 300 qualified demo requests for Tracking API v2.3 by 2026-12-31.

## Channels
- LinkedIn sponsored content (hero image: _hero-mountains.jpg_)
- Partner newsletter swap with two logistics media outlets
- Webinar on 2026-12-10: "Real-time visibility without the integration pain"

## Budget
USD 18,500 — see the Q4 Budget workbook in /Finance/Reports.
`;

// ─── Main ────────────────────────────────────────────────────────────────────

class CliError extends Error {}
function fail(message: string): never {
  throw new CliError(message);
}

const groups: Record<string, string> = {};
const groupMembers: Record<string, UserKey[]> = {};

async function wipe() {
  console.log("→ --reset: wiping database tables, bucket objects and Redis DB");
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length) {
    await db.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} CASCADE`);
  }
  for (const key of await listKeys()) await s3.delete(key);
  await redis.flushdb();
}

/** RFC 6238 TOTP (SHA-1, 30 s, 6 digits) for a base32 secret. */
function totp(base32: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const c of base32.replace(/=+$/, "").toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac("sha1", key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

async function enableTwoFactor(username: string, password: string) {
  const signIn = await auth.api.signInUsername({ body: { username, password }, returnHeaders: true });
  const cookie = signIn.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const headers = new Headers({ cookie });
  const enabled = await auth.api.enableTwoFactor({ body: { password }, headers });
  const secret = new URL(enabled.totpURI).searchParams.get("secret")!;
  await auth.api.verifyTOTP({ body: { code: totp(secret) }, headers });
  return { secret, backupCodes: enabled.backupCodes };
}

async function main() {
  console.log("→ anticloud seed\n");
  if (env.NODE_ENV === "test") fail("refusing to seed with NODE_ENV=test");

  if (RESET) await wipe();
  else if ((await db.user.count()) > 0) {
    fail("the database already has users. Re-run with --reset to WIPE everything and reseed.");
  }
  /** Fails with the "start anticloud-api first" message when the bucket does not exist yet. */
  await listKeys();
  const password = resolvePassword();

  console.log("→ fetching open-licensed media into .seed-cache/assets");
  await downloadAll(Object.entries(ASSETS));

  // ── Users ──
  console.log("\n→ users");
  for (const u of USERS) {
    const res = await auth.api.signUpEmail({
      body: { email: `${u.username}@${EMAIL_DOMAIN}`, password, name: u.name, username: u.username },
    });
    const joined = ago(u.joinedDaysAgo, 9);
    await db.user.update({
      where: { id: res.user.id },
      data: {
        role: u.role,
        emailVerified: true,
        storageQuota: u.quotaMiB === undefined ? null : BigInt(u.quotaMiB) * BigInt(MIB),
        disabledAt: u.disabled ? ago(21, 17) : null,
        disabledReason: u.disabled ?? null,
        createdAt: joined,
      },
    });
    users[u.key] = { id: res.user.id, name: u.name, username: u.username };
    console.log(`  ✓ ${u.username.padEnd(14)} ${u.role}`);
  }
  // Sign-up audit rows were written "now"; move them to the join date.
  await db.$executeRaw`
    UPDATE audit_log a SET "createdAt" = u."createdAt"
    FROM "user" u WHERE a.action = 'auth.sign_up' AND a."actorId" = u.id`;
  for (const u of USERS) {
    if (u.role !== "VIEWER") audit("raka", "role.set_system", ago(u.joinedDaysAgo - 0.01, 10), { type: "user", id: uid(u.key) }, { newRole: u.role });
    if (u.quotaMiB !== undefined) audit("sinta", "user.set_quota", ago(Math.max(1, u.joinedDaysAgo - 2)), { type: "user", id: uid(u.key) }, { quotaMiB: u.quotaMiB });
  }
  audit("sinta", "user.revoke_sessions", ago(21, 17), { type: "user", id: uid("oliver") });
  audit("sinta", "user.create", ago(21, 9), { type: "user", id: uid("lina") }, { role: "GUEST" });
  audit("raka", "user.delete", ago(140), { type: "user", id: "deleted-user" }, { username: "kevin.hartono" });
  audit("marcus", "user.reset_password", ago(33), { type: "user", id: uid("alex") });

  // ── 2FA ──
  let twoFactor: { secret: string; backupCodes: string[] } | null = null;
  try {
    twoFactor = await enableTwoFactor(users.dimas.username, password);
    await db.$executeRaw`UPDATE audit_log SET "createdAt" = ${ago(60)} WHERE action = 'auth.2fa_enable'`;
    console.log("  ✓ two-factor enabled for dimas.saputra");
  } catch (err) {
    console.warn(`  ⚠ could not enable 2FA for dimas.saputra: ${err instanceof Error ? err.message : err}`);
  }
  // Seed sign-ins happen through the API; drop their "now" sessions/audits.
  await db.$executeRaw`DELETE FROM audit_log WHERE action IN ('auth.sign_in', 'auth.sign_in_2fa_pending', 'auth.2fa_verified') AND "createdAt" > ${new Date(NOW - HOUR)}`;

  // ── Groups ──
  console.log("→ groups");
  const GROUPS: { name: string; description: string; by: UserKey; at: number; members: [UserKey, boolean][] }[] = [
    {
      name: "All Staff", description: "Everyone at Northwind Labs (employees only)", by: "raka", at: 400,
      members: [["raka", true], ["sinta", true], ["marcus", false], ["nadia", false], ["yuki", false], ["dimas", false], ["putri", false], ["alex", false]],
    },
    { name: "Leadership", description: "Founders and department leads", by: "raka", at: 390, members: [["raka", true], ["sinta", false], ["marcus", false]] },
    { name: "Engineering", description: "Platform and integrations engineers", by: "marcus", at: 370, members: [["marcus", true], ["dimas", true], ["alex", false]] },
    { name: "Marketing", description: "Brand, content and growth", by: "sinta", at: 290, members: [["nadia", true], ["yuki", false]] },
    { name: "Finance", description: "Accounting, payroll and budgets", by: "sinta", at: 380, members: [["sinta", true], ["putri", false]] },
    { name: "Design", description: "Product and brand design", by: "sinta", at: 270, members: [["yuki", true], ["nadia", false]] },
  ];
  for (const g of GROUPS) {
    const at = ago(g.at);
    const row = await db.group.create({
      data: { name: g.name, description: g.description, createdById: uid(g.by), createdAt: at, updatedAt: at },
    });
    groups[g.name] = row.id;
    groupMembers[g.name] = g.members.map(([k]) => k);
    audit(g.by, "group.create", at, { type: "group", id: row.id }, { name: g.name });
    for (const [k, isManager] of g.members) {
      const joinedAt = new Date(Math.max(at.getTime(), ago(USERS.find((u) => u.key === k)!.joinedDaysAgo - 1).getTime()));
      await db.groupMember.create({ data: { groupId: row.id, userId: uid(k), isManager, createdAt: joinedAt } });
      if (k !== g.by) {
        audit(g.by, "group.member_add", joinedAt, { type: "group", id: row.id }, { userId: uid(k) });
        notifyAt(k, "GROUP", `${users[g.by].name} added you to the group "${g.name}".`, joinedAt);
      }
      if (isManager && k !== g.by) audit(g.by, "group.member_manager", joinedAt, { type: "group", id: row.id }, { userId: uid(k), isManager: true });
    }
  }
  // Oliver was in Engineering before leaving — a former member is just gone.

  // ── Folders ──
  console.log("→ folders");
  const FOLDERS: [string, UserKey, number][] = [
    ["/Company", "raka", 400], ["/Company/Handbook", "raka", 399], ["/Company/Brand Assets", "yuki", 260],
    ["/Company/Library", "raka", 200],
    ["/Engineering", "marcus", 370], ["/Engineering/Architecture", "marcus", 360], ["/Engineering/Releases", "marcus", 300],
    ["/Engineering/Research", "dimas", 180], ["/Engineering/Security", "marcus", 150], ["/Engineering/Logs", "marcus", 40],
    ["/Engineering/Legacy", "marcus", 365],
    ["/Marketing", "nadia", 290], ["/Marketing/Campaigns", "nadia", 120], ["/Marketing/Campaigns/2026 Q4", "nadia", 60],
    ["/Finance", "sinta", 380], ["/Finance/Reports", "sinta", 370], ["/Finance/Expenses", "sinta", 360], ["/Finance/Contracts", "sinta", 200],
    ["/Design", "yuki", 270], ["/Design/Photography", "yuki", 250], ["/Design/3D", "yuki", 100],
    ["/Media", "yuki", 240], ["/Media/Video", "yuki", 240], ["/Media/Audio", "yuki", 230],
    ["/Inbox", "nadia", 50], ["/Inbox/Client Uploads", "nadia", 50],
    ["/Personal/dimas.saputra", "dimas", 240], ["/Personal/alex.morgan", "alex", 85],
  ];
  for (const [p, owner, d] of FOLDERS) await addFolder(p, owner, ago(d));

  await shareFolder("/Company", "raka", { group: "All Staff" }, "VIEWER", ago(399));
  await shareFolder("/Company/Brand Assets", "yuki", { group: "Design" }, "EDITOR", ago(259));
  await shareFolder("/Company/Brand Assets", "yuki", { group: "Marketing" }, "EDITOR", ago(258));
  await shareFolder("/Engineering", "marcus", { group: "Engineering" }, "EDITOR", ago(369));
  await shareFolder("/Engineering", "marcus", { group: "Leadership" }, "VIEWER", ago(368));
  await shareFolder("/Marketing", "nadia", { group: "Marketing" }, "EDITOR", ago(289));
  await shareFolder("/Marketing", "nadia", { group: "Leadership" }, "VIEWER", ago(288));
  await shareFolder("/Marketing/Campaigns/2026 Q4", "nadia", { user: "dimas" }, "VIEWER", ago(10), inFuture(14 * DAY));
  await shareFolder("/Finance", "sinta", { group: "Finance" }, "EDITOR", ago(379));
  await shareFolder("/Finance/Reports", "sinta", { user: "lina" }, "VIEWER", ago(20), inFuture(25 * DAY));
  await shareFolder("/Finance/Reports", "sinta", { user: "marcus" }, "VIEWER", ago(60));
  await shareFolder("/Design", "yuki", { group: "Design" }, "EDITOR", ago(269));
  await shareFolder("/Media", "yuki", { group: "All Staff" }, "VIEWER", ago(239));
  await shareFolder("/Media", "yuki", { group: "Marketing" }, "EDITOR", ago(238));
  await shareFolder("/Personal/alex.morgan", "alex", { user: "dimas" }, "EDITOR", ago(80));
  audit("marcus", "folder.unshare", ago(21, 17), { type: "folder", id: folders.get("/Engineering")! }, { userId: uid("oliver") });

  // ── Files ──
  console.log("→ files (uploading to MinIO)");
  const specs: FileSpec[] = [
    // Root & company-wide
    { ref: "welcome", owner: "raka", name: "Welcome to Anticloud.md", folder: "/", data: WELCOME_MD, mime: "text/markdown", at: ago(398), visibility: "PUBLIC", permanentUrl: true },
    { ref: "handbook", owner: "raka", name: "Employee Handbook.md", folder: "/Company/Handbook", data: HANDBOOK_V1, mime: "text/markdown", at: ago(120) },
    { ref: "policyDoc", owner: "sinta", name: "Policy Document Template.docx", folder: "/Company/Handbook", data: asset("docx"), mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", at: ago(95) },
    { ref: "reviewGuide", owner: "sinta", name: "Performance Review Guidelines.md", folder: "/", data: REVIEW_GUIDE_MD, mime: "text/markdown", at: ago(18), visibility: "PUBLIC", mentionRestricted: true },
    { ref: "newsletter", owner: "nadia", name: "Northwind Monthly - November 2026.html", folder: "/Company", data: NEWSLETTER_HTML, mime: "text/html", at: ago(4) },
    { ref: "epub", owner: "raka", name: "Pride and Prejudice - Jane Austen.epub", folder: "/Company/Library", data: asset("epub"), mime: "application/epub+zip", at: ago(150), visibility: "PUBLIC" },
    { ref: "font", owner: "yuki", name: "JetBrainsMono-Regular.ttf", folder: "/Company/Brand Assets", data: asset("font"), mime: "font/ttf", at: ago(255) },
    { ref: "svgLogo", owner: "yuki", name: "logo-mark.svg", folder: "/Company/Brand Assets", data: asset("svgLogo"), mime: "image/svg+xml", at: ago(254), visibility: "PUBLIC" },
    { ref: "pngAlpha", owner: "yuki", name: "logo-transparency-test.png", folder: "/Company/Brand Assets", data: asset("pngAlpha"), mime: "image/png", at: ago(253) },
    // Engineering
    { ref: "systemDesign", owner: "marcus", name: "Ingestion Pipeline - System Design.md", folder: "/Engineering/Architecture", data: SYSTEM_DESIGN_V1, mime: "text/markdown", at: ago(75) },
    { ref: "compose", owner: "dimas", name: "docker-compose.yml", folder: "/Engineering/Architecture", data: COMPOSE_YML, mime: "application/yaml", at: ago(70) },
    { ref: "schema", owner: "dimas", name: "shipment_event.sql", folder: "/Engineering/Architecture", data: SCHEMA_SQL, mime: "application/sql", at: ago(68) },
    { ref: "openapi", owner: "marcus", name: "tracking-api-v2.3.openapi.json", folder: "/Engineering/Architecture", data: OPENAPI_JSON, mime: "application/json", at: ago(30), visibility: "PUBLIC" },
    { ref: "normaliser", owner: "alex", name: "normalise.ts", folder: "/Engineering/Architecture", data: NORMALISER_TS, mime: "text/typescript", at: ago(26) },
    { ref: "deploy", owner: "alex", name: "deploy.sh", folder: "/Engineering/Releases", data: DEPLOY_SH, mime: "application/x-sh", at: ago(24) },
    { ref: "zip", owner: "marcus", name: "sindresorhus-is-main.zip", folder: "/Engineering/Releases", data: asset("zip"), mime: "application/zip", at: ago(45) },
    { ref: "tgz", owner: "dimas", name: "slugify-main.tar.gz", folder: "/Engineering/Releases", data: asset("tgz"), mime: "application/gzip", at: ago(44) },
    { ref: "gitignore", owner: "dimas", name: ".gitignore", folder: "/Engineering/Releases", data: asset("gitignore"), mime: "text/plain", at: ago(44) },
    { ref: "configYaml", owner: "alex", name: "feature-flags.staging.yaml", folder: "/Engineering/Releases", data: CONFIG_YAML, mime: "application/yaml", at: ago(12) },
    { ref: "attention", owner: "dimas", name: "Attention Is All You Need (Vaswani et al., 2017).pdf", folder: "/Engineering/Research", data: asset("attention"), mime: "application/pdf", at: ago(175), visibility: "PUBLIC", permanentUrl: true },
    { ref: "nist", owner: "marcus", name: "NIST SP 800-63B - Digital Identity Guidelines.pdf", folder: "/Engineering/Security", data: asset("nist"), mime: "application/pdf", at: ago(148), readOnly: true },
    { ref: "accessLog", owner: "marcus", name: "nginx-access-2026-11.log", folder: "/Engineering/Logs", data: accessLog(42_000), mime: "text/plain", at: ago(2) },
    { ref: "minutes", owner: "marcus", name: "Platform weekly sync - minutes.txt", folder: "/Engineering", data: MINUTES_TXT, mime: "text/plain", at: ago(6) },
    { ref: "legacy", owner: null, name: "legacy-build-notes.txt", folder: "/Engineering/Legacy", data: LEGACY_TXT, mime: "text/plain", at: ago(300) },
    { ref: "legacyGif", owner: null, name: "old-dashboard-demo.gif", folder: "/Engineering/Legacy", data: asset("earthGif"), mime: "image/gif", at: ago(299) },
    // Marketing
    { ref: "launchBrief", owner: "nadia", name: "Q4 Launch - Campaign Brief.md", folder: "/Marketing/Campaigns/2026 Q4", data: LAUNCH_BRIEF_MD, mime: "text/markdown", at: ago(55) },
    { ref: "launchDeck", owner: "nadia", name: "Q4 Launch Deck.pptx", folder: "/Marketing/Campaigns/2026 Q4", data: asset("pptx"), mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", at: ago(40) },
    { ref: "hero", owner: "nadia", name: "hero-mountains.jpg", folder: "/Marketing/Campaigns/2026 Q4", data: asset("mountainsDraft"), mime: "image/jpeg", at: ago(38) },
    { ref: "lake", owner: "yuki", name: "lake-banner.webp", folder: "/Marketing/Campaigns/2026 Q4", data: asset("lake"), mime: "image/webp", at: ago(36) },
    { ref: "puppy", owner: "yuki", name: "social-post-puppy.jpg", folder: "/Marketing/Campaigns/2026 Q4", data: asset("puppy"), mime: "image/jpeg", at: ago(35) },
    { ref: "puppyDup", owner: "nadia", name: "IMG_2048.jpg", folder: "/Marketing", data: asset("puppy"), mime: "image/jpeg", at: ago(9) },
    { ref: "wristband", owner: "nadia", name: "Event wristband proofs.jpg", folder: "/Marketing", data: asset("wristband"), mime: "image/jpeg", at: ago(1), expiresAt: inFuture(6 * HOUR) },
    // Finance
    { ref: "revenue", owner: "sinta", name: "Revenue by Region 2026.csv", folder: "/Finance/Reports", data: revenueCsv(9), mime: "text/csv", at: ago(66) },
    { ref: "budget", owner: "putri", name: "Q4 Budget Workbook.xlsx", folder: "/Finance/Reports", data: asset("xlsx"), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", at: ago(50) },
    { ref: "forecast", owner: "putri", name: "mrr_forecast.py", folder: "/Finance/Reports", data: FORECAST_PY, mime: "text/x-python", at: ago(14) },
    { ref: "expenses", owner: "putri", name: "Expenses Q3-Q4 2026.csv", folder: "/Finance/Expenses", data: expensesCsv(), mime: "text/csv", at: ago(16) },
    { ref: "nda", owner: "sinta", name: "Signed NDA - Acme Logistics.pdf", folder: "/Finance/Contracts", data: asset("dummyPdf"), mime: "application/pdf", at: ago(110), password: "acme2026", readOnly: true },
    { ref: "minutesOdt", owner: "sinta", name: "Board meeting minutes.odt", folder: "/Finance", data: asset("odt"), mime: "application/vnd.oasis.opendocument.text", at: ago(28) },
    // Design & media
    { ref: "hires", owner: "yuki", name: "JPG_Test - 21MP sample.jpg", folder: "/Design/Photography", data: asset("hiresJpg"), mime: "image/jpeg", at: ago(240) },
    { ref: "forest", owner: "yuki", name: "forest-trail.jpg", folder: "/Design/Photography", data: asset("forest"), mime: "image/jpeg", at: ago(160) },
    { ref: "coast", owner: "yuki", name: "coastline.jpg", folder: "/Design/Photography", data: asset("coast"), mime: "image/jpeg", at: ago(158) },
    { ref: "laptop", owner: "yuki", name: "workspace-laptop.jpg", folder: "/Design/Photography", data: asset("laptop"), mime: "image/jpeg", at: ago(157), visibility: "PUBLIC" },
    { ref: "desk", owner: "nadia", name: "desk-flatlay.jpg", folder: "/Design/Photography", data: asset("desk"), mime: "image/jpeg", at: ago(90) },
    { ref: "city", owner: "yuki", name: "city-night.jpg", folder: "/Design/Photography", data: asset("city"), mime: "image/jpeg", at: ago(7) },
    { ref: "avif", owner: "yuki", name: "kimono.avif", folder: "/Design/Photography", data: asset("avif"), mime: "image/avif", at: ago(65) },
    { ref: "glb", owner: "yuki", name: "Duck.glb", folder: "/Design/3D", data: asset("glb"), mime: "model/gltf-binary", at: ago(98) },
    { ref: "bunny", owner: "yuki", name: "Big Buck Bunny - clip.mp4", folder: "/Media/Video", data: asset("bunny"), mime: "video/mp4", at: ago(230), visibility: "PUBLIC" },
    { ref: "mp4", owner: "nadia", name: "product-teaser-5s.mp4", folder: "/Media/Video", data: asset("mp4"), mime: "video/mp4", at: ago(33) },
    { ref: "webm", owner: "yuki", name: "Volcano lava (4K sample).webm", folder: "/Media/Video", data: asset("webm"), mime: "video/webm", at: ago(130) },
    { ref: "mp3", owner: "nadia", name: "podcast-intro-jingle.mp3", folder: "/Media/Audio", data: asset("mp3"), mime: "audio/mpeg", at: ago(80) },
    { ref: "ogg", owner: "yuki", name: "ambient-loop.ogg", folder: "/Media/Audio", data: asset("ogg"), mime: "audio/ogg", at: ago(78) },
    { ref: "wav", owner: "yuki", name: "voiceover-take-3.wav", folder: "/Media/Audio", data: asset("wav"), mime: "audio/wav", at: ago(11) },
    // Personal
    { ref: "todo", owner: "dimas", name: "todo.md", folder: "/Personal/dimas.saputra", data: TODO_MD, mime: "text/markdown", at: ago(3) },
    { ref: "vpn", owner: "sinta", name: "Temporary - audit VPN access.txt", folder: "/", data: VPN_TXT, mime: "text/plain", at: ago(5), expiresAt: inFuture(2 * DAY) },
    { ref: "alexNotes", owner: "alex", name: "onboarding-notes.md", folder: "/Personal/alex.morgan", data: "# Onboarding\n\n- Staging access: done\n- Read ingestion design doc\n- Pair with Dimas on webhook retries\n", mime: "text/markdown", at: ago(84) },
    { ref: "oliverHandover", owner: "oliver", name: "handover - carrier integrations.md", folder: "/Engineering", data: "# Handover\n\nOpen work: Ninja Xpress sandbox credentials expire in December; JNE webhook signature rotation pending.\n", mime: "text/markdown", at: ago(23) },
    // Trash (soft-deleted, recoverable for 30 days)
    { ref: "oldLogo", owner: "yuki", name: "old-logo-draft.webp", folder: "/Company/Brand Assets", data: asset("oldLogo"), mime: "image/webp", at: ago(200), deletedAt: ago(3) },
    { ref: "untitled", owner: "nadia", name: "Untitled spreadsheet.csv", folder: "/Marketing", data: "name,email,company\n", mime: "text/csv", at: ago(40), deletedAt: ago(12) },
    { ref: "draftBrief", owner: "nadia", name: "Q4 brief - OLD DRAFT.md", folder: "/Marketing/Campaigns/2026 Q4", data: LAUNCH_BRIEF_MD.replace("300", "250"), mime: "text/markdown", at: ago(58), deletedAt: ago(27) },
    { ref: "dimasScratch", owner: "dimas", name: "scratch.sql", folder: "/Personal/dimas.saputra", data: "SELECT count(*) FROM shipment_event WHERE occurred_at > now() - interval '1 day';\n", mime: "application/sql", at: ago(15), deletedAt: ago(1) },
  ];
  for (const s of specs) {
    const f = await addFile(s);
    if (!f && s.data === null) console.warn(`  ⚠ skipped "${s.name}" (asset unavailable)`);
  }
  // Files the requester dropped through the REQUEST link (owner = link creator).
  const clientUploadAt = ago(2, 14);
  await addFile({ ref: "clientUpload1", owner: "nadia", name: "acme-logo-pack.zip", folder: "/Inbox/Client Uploads", data: asset("zip"), mime: "application/zip", at: clientUploadAt });
  await addFile({ ref: "clientUpload2", owner: "nadia", name: "acme-brand-guide.pdf", folder: "/Inbox/Client Uploads", data: asset("dummyPdf"), mime: "application/pdf", at: ago(1, 10) });
  console.log(`  ✓ ${Object.keys(files).length} files`);

  // Edits, versions and moves.
  await revise("handbook", HANDBOOK_V2, "sinta", ago(60));
  await revise("handbook", HANDBOOK_V3, "raka", ago(33));
  await db.file.update({ where: { id: files.handbook.id }, data: { isReadOnly: true } });
  audit("raka", "file.set_readonly", ago(33, 18), { type: "file", id: files.handbook.id }, { isReadOnly: true });
  await revise("systemDesign", SYSTEM_DESIGN_V2, "dimas", ago(20));
  await revise("revenue", revenueCsv(10, 1.02), "putri", ago(35));
  await revise("revenue", revenueCsv(11, 1.03), "sinta", ago(4));
  await revise("hero", asset("mountains"), "yuki", ago(30));
  await revise("todo", TODO_MD.replace("- [ ] Write ADR", "- [x] Write ADR"), "dimas", ago(1));
  if (files.launchBrief) {
    await db.file.update({ where: { id: files.launchBrief.id }, data: { displayName: "Q4 Launch - Campaign Brief (final).md", updatedAt: ago(22) } });
    audit("nadia", "file.rename", ago(22), { type: "file", id: files.launchBrief.id }, { from: "Q4 Launch - Campaign Brief.md", to: "Q4 Launch - Campaign Brief (final).md" });
  }
  if (files.desk) audit("nadia", "file.move", ago(89), { type: "file", id: files.desk.id }, { from: "/Marketing", to: "/Design/Photography" });
  if (files.oldLogo) audit("yuki", "file.restore", ago(150), { type: "file", id: files.oldLogo.id });

  // ── Tags ──
  console.log("→ tags, notes, mentions, stars");
  const TAGS: Record<string, string[]> = {
    welcome: ["onboarding", "guide"], handbook: ["policy", "hr", "onboarding"], policyDoc: ["policy", "template"],
    reviewGuide: ["hr", "confidential"], newsletter: ["newsletter", "internal"], epub: ["ebook", "public-domain"],
    font: ["brand", "typography"], svgLogo: ["brand", "logo"], pngAlpha: ["brand", "logo"],
    systemDesign: ["architecture", "design-doc", "ingestion"], compose: ["infra", "docker"], schema: ["database", "postgres"],
    openapi: ["api", "spec"], normaliser: ["typescript", "ingestion"], deploy: ["infra", "release"],
    zip: ["release", "archive"], tgz: ["release", "archive"], configYaml: ["config", "staging"],
    attention: ["ml", "research", "paper"], nist: ["security", "compliance"], accessLog: ["logs", "nginx"],
    minutes: ["meeting-notes"], legacy: ["legacy"], launchBrief: ["campaign", "q4-2026"], launchDeck: ["campaign", "q4-2026", "deck"],
    hero: ["campaign", "photo"], lake: ["campaign", "photo"], puppy: ["social", "photo"], revenue: ["finance", "report", "q4-2026"],
    budget: ["finance", "budget", "q4-2026"], forecast: ["finance", "python"], expenses: ["finance", "expenses"],
    nda: ["contract", "legal", "confidential"], minutesOdt: ["meeting-notes", "board"], hires: ["photo", "high-res"],
    forest: ["photo", "nature"], coast: ["photo", "nature"], laptop: ["photo", "workspace"], desk: ["photo", "workspace"],
    city: ["photo", "night"], avif: ["photo", "avif"], glb: ["3d", "model"], bunny: ["video", "public-domain"],
    mp4: ["video", "campaign"], webm: ["video", "4k"], mp3: ["audio", "podcast"], ogg: ["audio"], wav: ["audio", "voiceover"],
  };
  const tagIds = new Map<string, string>();
  for (const [ref, values] of Object.entries(TAGS)) {
    const f = files[ref];
    if (!f) continue;
    for (const value of values) {
      if (!tagIds.has(value)) tagIds.set(value, (await db.tag.create({ data: { value, createdAt: ago(400) } })).id);
      await db.fileTag.create({ data: { fileId: f.id, tagId: tagIds.get(value)! } });
      audit(f.owner ?? "marcus", "tag.add", new Date(f.contentUpdatedAt.getTime() + 10 * 60_000), { type: "file", id: f.id }, { tag: value });
    }
  }

  // ── Notes (versioned) ──
  const NOTES: [string, [UserKey, string, number][]][] = [
    ["handbook", [
      ["raka", "Draft for leadership review. Comments welcome until end of month.", 119],
      ["sinta", "Added leave and security sections. @raka please approve.", 60],
      ["raka", "Approved on 2026-11-02. Read-only from now on; ask HR for changes.", 33],
    ]],
    ["systemDesign", [
      ["marcus", "Owner: Marcus. Reviewers: @dimas.saputra, @alex.morgan.", 74],
      ["dimas", "Decision recorded: idempotent upsert, no exactly-once. Capacity table added.", 20],
    ]],
    ["revenue", [
      ["sinta", "Source: billing export, MRR in USD. Refreshed monthly by Finance.", 66],
      ["sinta", "November numbers added. Singapore restated after the FX correction.", 4],
    ]],
    ["launchDeck", [["nadia", "v3 after agency feedback. View-only link sent to the agency.", 39]]],
    ["nda", [["sinta", "Countersigned copy. Password shared with Legal only.", 110]]],
    ["attention", [["dimas", "Reference for the carrier-code classification experiment.", 175]]],
    ["accessLog", [["marcus", "November traffic for the capacity review. Compressed copy queued.", 2]]],
    ["hires", [["yuki", "Full-resolution master. Use the thumbnail for previews.", 240]]],
  ];
  for (const [ref, entries] of NOTES) {
    const f = files[ref];
    if (!f) continue;
    let version = 0;
    for (const [author, body, d] of entries) {
      const at = ago(d);
      await db.fileNote.create({ data: { fileId: f.id, version: ++version, body, authorId: uid(author), createdAt: at } });
      audit(author, "note.save", at, { type: "file", id: f.id }, { version });
      if (f.owner && f.owner !== author) notifyAt(f.owner, "NOTE", `${users[author].name} updated the note on "${f.name}".`, at, f.id);
    }
  }

  // ── Mentions ──
  const MENTIONS: [string, UserKey, UserKey, number][] = [
    ["handbook", "raka", "sinta", 60], ["systemDesign", "dimas", "marcus", 74], ["systemDesign", "alex", "marcus", 74],
    ["reviewGuide", "sinta", "sinta", 18], ["reviewGuide", "marcus", "sinta", 18], ["reviewGuide", "nadia", "sinta", 18],
    ["launchBrief", "yuki", "nadia", 54], ["vpn", "lina", "sinta", 5], ["budget", "sinta", "putri", 49],
  ];
  for (const [ref, who, by, d] of MENTIONS) {
    const f = files[ref];
    if (!f) continue;
    const at = ago(d);
    await db.fileMention.create({ data: { fileId: f.id, mentionedUserId: uid(who), addedById: uid(by), createdAt: at } });
    audit(by, "mention.add", at, { type: "file", id: f.id }, { userId: uid(who) });
    if (who !== by) notifyAt(who, "MENTION", `${users[by].name} mentioned you in "${f.name}".`, at, f.id);
  }

  // ── Stars ──
  const STARS: [UserKey, string[]][] = [
    ["raka", ["handbook", "revenue", "systemDesign", "launchDeck"]],
    ["sinta", ["revenue", "budget", "nda", "expenses"]],
    ["marcus", ["systemDesign", "openapi", "accessLog", "nist"]],
    ["nadia", ["launchDeck", "hero", "lake", "mp4"]],
    ["yuki", ["hires", "svgLogo", "font", "webm"]],
    ["dimas", ["attention", "schema", "todo", "systemDesign"]],
    ["putri", ["budget", "forecast"]],
    ["alex", ["normaliser", "deploy", "handbook"]],
    ["lina", ["revenue"]],
  ];
  for (const [who, refs] of STARS) {
    for (const ref of refs) {
      if (files[ref]) await db.fileStar.create({ data: { userId: uid(who), fileId: files[ref].id, createdAt: ago(int(1, 30)) } });
    }
  }

  // ── Direct and group file grants ──
  console.log("→ grants, share links, jobs");
  const GRANTS: [string, UserKey, Role, UserKey, number, Date | null][] = [
    ["revenue", "raka", "VIEWER", "sinta", 65, null],
    ["nist", "alex", "EDITOR", "marcus", 10, inFuture(10 * DAY)],
    ["todo", "alex", "VIEWER", "dimas", 40, ago(5)], // expired grant (ignored, cleaned by maintenance)
    ["budget", "lina", "VIEWER", "putri", 20, inFuture(25 * DAY)],
    ["budget", "sinta", "ADMIN", "putri", 49, null],
    ["nda", "raka", "VIEWER", "sinta", 100, null],
    ["hero", "dimas", "VIEWER", "nadia", 29, null],
    ["mp4", "marcus", "EDITOR", "nadia", 32, null],
    ["alexNotes", "marcus", "VIEWER", "alex", 83, null],
    ["oliverHandover", "dimas", "EDITOR", "oliver", 23, null],
    ["wav", "nadia", "EDITOR", "yuki", 10, null],
  ];
  for (const [ref, to, role, by, d, expiresAt] of GRANTS) {
    const f = files[ref];
    if (!f) continue;
    const at = ago(d);
    await db.filePermission.create({ data: { fileId: f.id, userId: uid(to), role, grantedById: uid(by), expiresAt, createdAt: at } });
    audit(by, "role.grant_file", at, { type: "file", id: f.id }, { targetUserId: uid(to), role, expiresAt: expiresAt?.toISOString() ?? null });
    notifyAt(to, "SHARE", `${users[by].name} shared "${f.name}" with you as ${SHARE_LABEL[role]}${expiresAt && expiresAt.getTime() > NOW ? ` until ${expiresAt.toISOString().slice(0, 10)}` : ""}.`, at, f.id);
  }
  if (files.minutes) audit("marcus", "role.revoke_file", ago(21, 17), { type: "file", id: files.minutes.id }, { targetUserId: uid("oliver") });

  const GROUP_GRANTS: [string, string, Role, UserKey, number, Date | null][] = [
    ["launchDeck", "Leadership", "VIEWER", "nadia", 39, null],
    ["systemDesign", "Engineering", "EDITOR", "marcus", 74, null],
    ["budget", "Leadership", "VIEWER", "putri", 48, null],
    ["newsletter", "All Staff", "VIEWER", "nadia", 4, null],
    ["mp3", "Marketing", "EDITOR", "nadia", 79, inFuture(30 * DAY)],
  ];
  for (const [ref, group, role, by, d, expiresAt] of GROUP_GRANTS) {
    const f = files[ref];
    if (!f) continue;
    const at = ago(d);
    await db.fileGroupPermission.create({ data: { fileId: f.id, groupId: groups[group], role, grantedById: uid(by), expiresAt, createdAt: at } });
    audit(by, "role.grant_group", at, { type: "file", id: f.id }, { groupId: groups[group], role });
    for (const m of groupMembers[group]) {
      if (m !== by) notifyAt(m, "SHARE", `${users[by].name} shared "${f.name}" with ${group} as ${SHARE_LABEL[role]}.`, at, f.id);
    }
  }

  // ── Share links ──
  const linkReport: string[] = [];
  const BROWSERS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
    "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  ];
  const PUBLIC_IPS = ["203.0.113.24", "198.51.100.77", "192.0.2.150", "203.0.113.201", "198.51.100.9"];

  interface LinkSpec {
    label: string;
    by: UserKey;
    kind: "FILE" | "FOLDER" | "REQUEST";
    target: string; // file ref or folder path
    createdDaysAgo: number;
    expiresAt?: Date;
    password?: string;
    maxDownloads?: number;
    downloadCount?: number;
    maxViews?: number;
    viewCount?: number;
    allowDownload?: boolean;
    recipientEmail?: string;
    revoked?: boolean;
    maxUploadMiB?: number;
    allowedExtensions?: string[];
    maxUploads?: number;
    uploadCount?: number;
    accesses?: [ShareAccessEvent, string | null][];
    state: string;
  }
  const LINKS: LinkSpec[] = [
    { label: "Agency review", by: "nadia", kind: "FILE", target: "launchDeck", createdDaysAgo: 39, allowDownload: false, viewCount: 14,
      accesses: [["VIEW", null], ["VIEW", null], ["VIEW", null]], state: "view-only (downloads blocked)" },
    { label: "Acme - signed NDA", by: "sinta", kind: "FILE", target: "nda", createdDaysAgo: 6, expiresAt: inFuture(7 * DAY), password: "Acme-Legal-26",
      maxDownloads: 3, downloadCount: 1, accesses: [["VIEW", null], ["DOWNLOAD", null]], state: "password + expiry + 1/3 downloads" },
    { label: "Press kit", by: "nadia", kind: "FOLDER", target: "/Marketing/Campaigns/2026 Q4", createdDaysAgo: 8, expiresAt: inFuture(21 * DAY),
      accesses: [["VIEW", null], ["DOWNLOAD", "hero-mountains.jpg"], ["DOWNLOAD", "lake-banner.webp"], ["VIEW", null]], downloadCount: 2, state: "folder link (browse + download)" },
    { label: "Client asset drop", by: "nadia", kind: "REQUEST", target: "/Inbox/Client Uploads", createdDaysAgo: 3, expiresAt: inFuture(14 * DAY),
      maxUploadMiB: 25, allowedExtensions: ["pdf", "jpg", "png", "zip"], maxUploads: 20, uploadCount: 2,
      accesses: [["VIEW", null], ["UPLOAD", "acme-logo-pack.zip"], ["UPLOAD", "acme-brand-guide.pdf"]], state: "file request (upload-only, 2/20 used)" },
    { label: "Research paper", by: "dimas", kind: "FILE", target: "attention", createdDaysAgo: 60, viewCount: 41, downloadCount: 17,
      accesses: [["VIEW", null], ["DOWNLOAD", null], ["VIEW", null], ["DOWNLOAD", null]], state: "open link" },
    { label: "Teaser for partner", by: "nadia", kind: "FILE", target: "mp4", createdDaysAgo: 5, maxViews: 5, viewCount: 2,
      recipientEmail: "partner@example.org", accesses: [["VIEW", null], ["VIEW", null]], state: "emailed link, 2/5 views" },
    { label: "One-time download", by: "yuki", kind: "FILE", target: "hires", createdDaysAgo: 15, maxDownloads: 1, downloadCount: 1,
      accesses: [["VIEW", null], ["DOWNLOAD", null]], state: "exhausted (1/1 downloads)" },
    { label: "Old budget preview", by: "putri", kind: "FILE", target: "budget", createdDaysAgo: 45, expiresAt: ago(15), viewCount: 6,
      accesses: [["VIEW", null]], state: "expired" },
    { label: "Wrong recipient", by: "sinta", kind: "FILE", target: "revenue", createdDaysAgo: 30, revoked: true, viewCount: 1,
      accesses: [["VIEW", null]], state: "revoked" },
  ];
  const origin = env.APP_URL.replace(/\/$/, "");
  for (const l of LINKS) {
    const isFile = l.kind === "FILE";
    const f = isFile ? files[l.target] : null;
    if (isFile && !f) continue;
    const at = ago(l.createdDaysAgo);
    const { token, tokenNonce } = mintShareToken();
    const accesses = (l.accesses ?? []).map(([event, detail], i) => {
      const ua = pick(BROWSERS);
      return {
        event, detail,
        ip: coarseIp(pick(PUBLIC_IPS)), userAgent: coarseUserAgent(ua),
        createdAt: new Date(at.getTime() + ((i + 1) * (NOW - at.getTime())) / ((l.accesses?.length ?? 1) + 1)),
      };
    });
    const link = await db.shareLink.create({
      data: {
        kind: l.kind,
        fileId: f?.id ?? null,
        folderId: isFile ? null : folders.get(l.target)!,
        token, tokenNonce, label: l.label, createdById: uid(l.by),
        expiresAt: l.expiresAt ?? null,
        passwordHash: l.password ? await hashSharePassword(l.password) : null,
        maxDownloads: l.maxDownloads ?? null, downloadCount: l.downloadCount ?? 0,
        maxViews: l.maxViews ?? null, viewCount: l.viewCount ?? accesses.filter((a) => a.event === "VIEW").length,
        allowDownload: l.allowDownload ?? true,
        recipientEmail: l.recipientEmail ?? null,
        maxUploadBytes: l.maxUploadMiB ? BigInt(l.maxUploadMiB) * BigInt(MIB) : null,
        allowedExtensions: l.allowedExtensions ?? [],
        maxUploads: l.maxUploads ?? null, uploadCount: l.uploadCount ?? 0,
        revokedAt: l.revoked ? ago(29) : null,
        lastAccessAt: accesses.at(-1)?.createdAt ?? null,
        createdAt: at,
        accesses: { create: accesses },
      },
    });
    audit(l.by, "share_link.create", at, { type: l.kind === "FILE" ? "file" : "folder", id: f?.id ?? folders.get(l.target)! }, { linkId: link.id, kind: l.kind });
    if (l.revoked) audit(l.by, "share_link.revoke", ago(29), { type: "file", id: f!.id }, { linkId: link.id });
    for (const a of accesses) {
      if (a.event === "DOWNLOAD") {
        audit(null, "share_link.download", a.createdAt, f ? { type: "file", id: f.id } : { type: "folder", id: link.folderId! }, { linkId: link.id, name: a.detail });
      }
      if (a.event === "UPLOAD") {
        audit(null, "share_link.upload", a.createdAt, { type: "folder", id: link.folderId! }, { linkId: link.id, name: a.detail });
        notifyAt(l.by, "SHARE", `"${a.detail}" was uploaded to "${l.target.split("/").pop()}" through your file request "${l.label}"`, a.createdAt);
      }
      if (a.event === "VIEW" && rand() < 0.5) {
        notifyAt(l.by, "SHARE", `Your share link "${l.label}" was opened${l.recipientEmail ? ` by ${l.recipientEmail}` : ""} (${a.userAgent})`, a.createdAt, f?.id ?? null);
      }
    }
    if (l.password) audit(null, "share_link.unlock_failed", ago(5, 22), { type: "file", id: f!.id }, { linkId: link.id });
    linkReport.push(`  ${l.label.padEnd(22)} ${l.state.padEnd(40)} ${origin}/s/${tokenFromNonce(tokenNonce)}${l.password ? `   (password: ${l.password})` : ""}`);
  }

  // ── Activity history (sign-ins, downloads, misc admin events) ──
  for (const u of USERS) {
    if (u.disabled) continue;
    const sessions = u.role === "GUEST" ? 4 : int(10, 24);
    for (let i = 0; i < sessions; i++) {
      const at = ago(rand() * 29);
      if (u.key === "dimas") {
        audit("dimas", "auth.sign_in_2fa_pending", at, { type: "user", id: uid("dimas") });
        audit("dimas", "auth.2fa_verified", new Date(at.getTime() + 20_000), { type: "user", id: uid("dimas") });
      } else {
        audit(u.key, "auth.sign_in", at, { type: "user", id: uid(u.key) });
      }
    }
  }
  audit(null, "auth.sign_in_failed", ago(2, 3), null, { identifier: "admin" });
  audit(null, "auth.sign_in_failed", ago(2, 3), null, { identifier: "root" });
  audit(null, "auth.sign_in_failed", ago(9, 23), null, { identifier: "oliver.grant" });
  audit("alex", "auth.password_change", ago(32), { type: "user", id: uid("alex") });
  audit(null, "file.unlock_failed", ago(1, 16), files.nda ? { type: "file", id: files.nda.id } : null);

  const readable: Record<UserKey, string[]> = {
    raka: ["handbook", "revenue", "launchDeck", "budget", "nda", "systemDesign"],
    sinta: ["revenue", "budget", "expenses", "nda", "handbook"],
    marcus: ["systemDesign", "accessLog", "nist", "openapi", "revenue", "minutes"],
    nadia: ["launchDeck", "hero", "lake", "puppy", "mp4", "launchBrief"],
    yuki: ["hires", "forest", "svgLogo", "webm", "lake"],
    dimas: ["attention", "systemDesign", "schema", "todo", "compose"],
    putri: ["budget", "forecast", "expenses", "revenue"],
    alex: ["normaliser", "deploy", "systemDesign", "handbook", "nist"],
    lina: ["budget", "revenue"],
    oliver: [],
  };
  for (const [who, refs] of Object.entries(readable) as [UserKey, string[]][]) {
    for (const ref of refs) {
      const f = files[ref];
      if (!f) continue;
      for (let i = int(1, 3); i > 0; i--) audit(who, "file.download", ago(rand() * 27), { type: "file", id: f.id });
    }
  }
  if (files.attention) for (let i = 0; i < 6; i++) audit(null, "file.permanent_url_serve", ago(rand() * 20), { type: "file", id: files.attention.id });

  // ── Historical jobs (admin Jobs view) ──
  const historical: { type: JobType; status: JobStatus; payload: Prisma.InputJsonValue; attempts: number; error?: string; result?: Prisma.InputJsonValue; d: number }[] = [
    { type: "COMPRESSION", status: "DEAD_LETTER", payload: { fileId: files.webm?.id ?? "missing", userId: uid("yuki") }, attempts: 3, error: "File type is already compressed", d: 120 },
    { type: "THUMBNAIL", status: "FAILED", payload: { fileId: "f3b1c2d4-0000-4000-8000-000000000000" }, attempts: 2, error: "Input buffer contains unsupported image format", d: 45 },
    { type: "TTL_EXPIRY", status: "COMPLETED", payload: {}, attempts: 1, result: { expired: 3 }, d: 14 },
    { type: "TTL_EXPIRY", status: "COMPLETED", payload: {}, attempts: 1, result: { expired: 0 }, d: 7 },
  ];
  for (const j of historical) {
    const at = ago(j.d);
    await db.job.create({
      data: {
        type: j.type, status: j.status, payload: j.payload, attempts: j.attempts, maxAttempts: j.attempts,
        error: j.error ?? null, result: j.result ?? Prisma.JsonNull,
        startedAt: at, completedAt: j.status === "COMPLETED" ? new Date(at.getTime() + 4_000) : null,
        createdAt: at, updatedAt: new Date(at.getTime() + 60_000),
      },
    });
  }
  notifyAt("yuki", "JOB", `Compression of "Volcano lava (4K sample).webm" failed: file type is already compressed.`, ago(120));

  // ── Persist audit + notifications, search vectors ──
  console.log("→ audit trail, notifications, search index");
  for (let i = 0; i < auditRows.length; i += 500) await db.auditLog.createMany({ data: auditRows.slice(i, i + 500) });
  await db.notification.createMany({ data: notificationRows });
  /** Same weights as core::search::update_search_vector: name A, tags B, mentions C, note D. */
  await db.$executeRaw`
    UPDATE "file"
    SET "searchVector" =
      setweight(to_tsvector('english', coalesce("displayName", '')), 'A') ||
      setweight(to_tsvector('english', coalesce((
        SELECT string_agg(t.value, ' ')
        FROM file_tag ft
        JOIN tag t ON ft."tagId" = t.id
        WHERE ft."fileId" = file.id
      ), '')), 'B') ||
      setweight(to_tsvector('english', coalesce((
        SELECT string_agg(u.username, ' ')
        FROM file_mention fm
        JOIN "user" u ON fm."mentionedUserId" = u.id
        WHERE fm."fileId" = file.id
      ), '')), 'C') ||
      setweight(to_tsvector('english', coalesce((
        SELECT body
        FROM file_note fn
        WHERE fn."fileId" = file.id
        ORDER BY version DESC
        LIMIT 1
      ), '')), 'D')
    WHERE id = ANY(${Object.values(files).map((f) => f.id)}::text[])`;

  // Sign-ups and the 2FA setup above opened sessions; nobody is signed in yet.
  await db.session.deleteMany({});
  const sessionKeys = await redis.keys("session:*");
  if (sessionKeys.length) await redis.del(...sessionKeys);

  // ── Report ──
  const out: string[] = [];
  out.push("Anticloud demo data — sign-in credentials", "", `App URL:  ${origin}`, `Password (all accounts): ${password}`, "");
  out.push("  username        email                                role         notes");
  for (const u of USERS) {
    const notes = [
      u.disabled ? "DISABLED (sign-in refused)" : "",
      u.key === "dimas" && twoFactor ? "2FA on (TOTP secret below)" : "",
      u.quotaMiB ? `quota ${u.quotaMiB} MiB` : u.quotaMiB === 0 ? "quota unlimited" : "",
      u.role === "GUEST" ? "external auditor, read-only" : "",
    ].filter(Boolean).join("; ");
    out.push(`  ${u.username.padEnd(15)} ${`${u.username}@${EMAIL_DOMAIN}`.padEnd(36)} ${u.role.padEnd(12)} ${notes}`);
  }
  if (twoFactor) {
    out.push("", `dimas.saputra TOTP secret: ${twoFactor.secret}`, `dimas.saputra backup codes: ${twoFactor.backupCodes.join(" ")}`);
  }
  out.push("", "Password-protected file: \"Signed NDA - Acme Logistics.pdf\" → file password: acme2026", "", "Share links:", ...linkReport);
  const report = out.join("\n");
  await writeFile(path.join(CACHE_DIR, "credentials.txt"), report + "\n", { mode: 0o600 });

  console.log(`\n✅ Seed complete: ${USERS.length} users, ${Object.keys(groups).length} groups, ${folders.size} folders, ${Object.keys(files).length} files, ${auditRows.length} audit entries, ${notificationRows.length} notifications.\n`);
  console.log(report);
  console.log("\n(saved to .seed-cache/credentials.txt)");
  console.log("\nNext: queue the derived work with the Rust CLI (it owns the job queue):");
  if (backendEnv.CLAMAV_HOST) console.log("  anticloud-cli backfill scans");
  console.log("  anticloud-cli backfill thumbnails");
}

main()
  .then(async () => {
    await db.$disconnect();
    redis.disconnect();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(err instanceof CliError ? `\n✗ ${err.message}\n` : "\n✗ Seed failed:", err instanceof CliError ? "" : err);
    await db.$disconnect().catch(() => {});
    redis.disconnect();
    process.exit(1);
  });
