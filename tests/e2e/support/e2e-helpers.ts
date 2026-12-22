import { createHmac, randomInt, randomUUID } from "node:crypto";
import type { APIRequestContext, Browser, BrowserContext, Page, TestInfo } from "@playwright/test";
import { expect } from "@playwright/test";

/**
 * Helpers shared by the e2e workflow specs. Everything goes through the app's
 * own UI or HTTP API (never the database), so each spec exercises the real
 * request path end to end.
 */

export const PASSWORD = "Correct-Horse-Battery-9";

/** Short unique token for names (specs share one database). */
export function uid(): string {
  return randomUUID().replace(/-/g, "").slice(0, 10);
}

/** A unique, human-readable name tied to the running test. */
export function uniqueName(prefix: string, ext = ""): string {
  return `${prefix}-${uid()}${ext}`;
}

/**
 * A distinct client address for one browser context. The gateway keys the
 * per-IP rate limits (Better-Auth sign-in / sign-up, token routes) on the last
 * X-Forwarded-For entry outside its trusted private ranges, so each context
 * that signs in or signs up gets its own address, like separate devices. The
 * addresses come from 198.18.0.0/15 (RFC 2544 benchmarking): never routed, and
 * not private, so docker/caddy/Caddyfile does not skip them as proxy hops.
 */
export function clientIp(): string {
  return `198.${randomInt(18, 20)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

export function appOrigin(info: TestInfo): string {
  const base = info.project.use.baseURL;
  if (!base) throw new Error("baseURL is not configured");
  return new URL(base).origin;
}

/** A fresh, anonymous browser context with its own client address. */
export async function anonymousContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({
    storageState: { cookies: [], origins: [] },
    extraHTTPHeaders: { "x-forwarded-for": clientIp() },
  });
}

export interface FreshAccount {
  context: BrowserContext;
  page: Page;
  username: string;
  email: string;
  name: string;
  password: string;
  id: string;
}

/**
 * Registers a brand-new account through `POST /api/auth/sign-up/email` (the
 * same endpoint the sign-up page calls) in its own browser context and returns
 * that signed-in context. Used by flows that change credentials or sessions,
 * so the shared seeded accounts are never signed out.
 */
export async function freshAccount(browser: Browser, info: TestInfo, prefix = "fresh"): Promise<FreshAccount> {
  const context = await anonymousContext(browser);
  const username = `${prefix}_${uid()}`.toLowerCase();
  const email = `${username}@example.test`;
  const name = `Fresh ${username}`;
  const res = await context.request.post("/api/auth/sign-up/email", {
    data: { name, username, email, password: PASSWORD },
    headers: { origin: appOrigin(info) },
  });
  expect(res.status(), await res.text()).toBe(200);
  const body = (await res.json()) as { user: { id: string } };
  const page = await context.newPage();
  return { context, page, username, email, name, password: PASSWORD, id: body.user.id };
}

/** Signs in through the sign-in form. */
export async function signInViaForm(page: Page, credential: string, password: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email or Username").fill(credential);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: /^sign in$/i }).click();
}

export interface ApiUploadOptions {
  name: string;
  content?: string | Buffer;
  mimeType?: string;
  folderPath?: string;
  visibility?: "PRIVATE" | "PUBLIC";
  password?: string;
  expiresAt?: Date;
}

export interface ApiUploaded {
  id: string;
  sha256: string;
  duplicates: { displayName: string; folderPath: string }[];
}

/**
 * Uploads real bytes through `POST /api/files/upload` with the caller's
 * session (the same request the upload dialog sends).
 */
export async function apiUpload(
  request: APIRequestContext,
  info: TestInfo,
  opts: ApiUploadOptions,
): Promise<ApiUploaded> {
  const res = await apiUploadRaw(request, info, opts);
  expect(res.status(), await res.text()).toBe(201);
  return (await res.json()) as ApiUploaded;
}

export async function apiUploadRaw(request: APIRequestContext, info: TestInfo, opts: ApiUploadOptions) {
  const content = opts.content ?? `content of ${opts.name} ${uid()}`;
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  const headers: Record<string, string> = {
    origin: appOrigin(info),
    "content-type": opts.mimeType ?? "text/plain",
    "x-display-name": encodeURIComponent(opts.name),
    "x-folder-path": encodeURIComponent(opts.folderPath ?? "/"),
    "x-visibility": opts.visibility ?? "PRIVATE",
  };
  if (opts.password) headers["x-file-password"] = encodeURIComponent(opts.password);
  if (opts.expiresAt) headers["x-expires-at"] = opts.expiresAt.toISOString();
  return request.post("/api/files/upload", { data: bytes, headers });
}

/** Expects a sonner toast with the given text. */
export interface AppResponse {
  status: number;
  contentType: string | null;
  body: Buffer;
  text(): string;
}

/**
 * GET app content the way the app's own pages do: a same-origin `fetch` run
 * inside the page, with the page's cookies. The proxy serves file bytes
 * (`/api/files/*`, `/api/jobs/*`) only to requests the browser labels
 * `Sec-Fetch-Site: same-origin`; Playwright's `page.request` client sends no
 * Fetch-Metadata headers and is refused like any non-browser client. A page
 * that is not on the app yet is first sent to `/public` (open to everyone).
 */
export async function appGet(page: Page, url: string): Promise<AppResponse> {
  if (!/^https?:/.test(page.url())) await page.goto("/public");
  const res = await page.evaluate(async (u) => {
    const r = await fetch(u, { credentials: "same-origin", cache: "no-store" });
    const bytes = new Uint8Array(await r.arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { status: r.status, contentType: r.headers.get("content-type"), base64: btoa(bin) };
  }, url);
  const body = Buffer.from(res.base64, "base64");
  return { status: res.status, contentType: res.contentType, body, text: () => body.toString("utf8") };
}

export async function expectToast(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: text }).first()).toBeVisible();
}

/** Opens a file's row menu in the list view and returns the menu locator. */
export async function openRowMenu(page: Page, displayName: string) {
  await page.getByRole("button", { name: `Actions for ${displayName}`, exact: true }).first().click();
  return page.getByRole("menu");
}

// ─── TOTP (RFC 6238) ────────────────────────────────────────────────────────

function base32Decode(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = input.replace(/=+$/g, "").replace(/\s+/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The current 6-digit TOTP for a base32 secret (SHA-1, 30 s period). */
export function totp(secret: string, at = Date.now()): string {
  const counter = Math.floor(at / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, "0");
}

/**
 * A TOTP that stays valid for at least a few seconds: waits out the end of the
 * current 30 s window so the code is not rejected mid-submit.
 */
export async function stableTotp(secret: string): Promise<string> {
  const remaining = 30_000 - (Date.now() % 30_000);
  if (remaining < 5_000) await new Promise((r) => setTimeout(r, remaining + 250));
  return totp(secret);
}

/** A minimal valid PNG (1x1, red) for image previews and avatars. */
export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64",
);

/** A minimal valid single-page PDF. */
export function minimalPdf(text = "Hello PDF"): Buffer {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${`BT /F1 12 Tf 20 100 Td (${text}) Tj ET`.length} >>\nstream\nBT /F1 12 Tf 20 100 Td (${text}) Tj ET\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

/** A tiny valid WAV (0.1 s of silence) for audio previews. */
export function silentWav(): Buffer {
  const sampleRate = 8000;
  const samples = 800;
  const data = Buffer.alloc(samples);
  data.fill(128);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
