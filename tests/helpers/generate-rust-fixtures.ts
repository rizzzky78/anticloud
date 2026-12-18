/**
 * Writes `backend/fixtures/crypto.json`: outputs of the real TypeScript crypto
 * and email code for fixed inputs, so the Rust port (`anticloud_core::crypto`,
 * `anticloud_core::email`) can prove byte-for-byte compatibility
 * (RUST_MIGRATION.md §6, §7.10).
 *
 * Run from the repository root: `bun tests/helpers/generate-rust-fixtures.ts`.
 * Re-run (and commit the JSON) whenever Better-Auth, better-call or the share
 * link / email helpers change. Randomised outputs (scrypt salts, XChaCha
 * nonces) differ on every run; the Rust tests only depend on the inputs and on
 * the TS functions verifying their own output, which this script asserts.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

/** Fixed, non-secret fixture key (≥ 32 characters, as `lib/env.ts` requires). */
const SECRET = "anticloud-rust-fixture-secret-0123456789abcdef";

/**
 * `lib/env.ts` validates the whole environment on import. These values only
 * satisfy the schema; nothing here connects to a database, Redis or SMTP.
 */
Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/fixture",
  REDIS_URL: "redis://127.0.0.1:1",
  MINIO_ENDPOINT: "127.0.0.1",
  MINIO_PORT: "1",
  MINIO_ACCESS_KEY: "fixture",
  MINIO_SECRET_KEY: "fixture",
  MINIO_BUCKET: "fixture",
  BETTER_AUTH_SECRET: SECRET,
  BETTER_AUTH_URL: "http://localhost:3000",
  APP_URL: "http://localhost:3000",
  CRON_SECRET: "fixture-cron-secret-0123",
  EMAIL_FROM: "Anticloud <noreply@example.com>",
  SMTP_URL: "smtp://127.0.0.1:1",
});

/**
 * `lib/share-links.ts` imports `lib/db.ts`, which needs a generated Prisma
 * client. None of the functions used here query, so an inert stand-in keeps
 * the script independent of `prisma generate`.
 */
Bun.plugin({
  name: "inert-prisma-client",
  setup(build) {
    const inertSql = () => ({});
    build.module("@prisma/client", () => ({
      exports: {
        PrismaClient: class {},
        Prisma: { sql: inertSql, raw: inertSql, join: inertSql, empty: {} },
        Role: { SUPERADMIN: "SUPERADMIN", ADMIN: "ADMIN", EDITOR: "EDITOR", VIEWER: "VIEWER", GUEST: "GUEST" },
        File: {},
        User: {},
      },
      loader: "object",
    }));
  },
});

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`fixture self-check failed: ${message}`);
}

async function main(): Promise<void> {
  const shareLinks = await import("@/lib/share-links");
  const filePassword = await import("@/lib/file-password");
  const email = await import("@/lib/email");
  const { symmetricEncrypt, symmetricDecrypt } = await import("better-auth/crypto");
  const { serializeSignedCookie } = await import("better-call");

  const sessionTokens = ["Zr0uKqW3nL5oVb8cXy2Hj4Mf6Ta9Ds1E", "short", "token.with.dots"];
  const sessionCookies = [];
  for (const token of sessionTokens) {
    const header = await serializeSignedCookie("better-auth.session_token", token, SECRET);
    const value = header.slice(header.indexOf("=") + 1);
    sessionCookies.push({ token, value });
  }

  const shareTokens = ["nonce-a", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYX", "ünïcødé-nonce"].map((nonce) => {
    const token = shareLinks.tokenFromNonce(nonce);
    return { nonce, token, hash: shareLinks.hashShareToken(token) };
  });

  const passwords = ["hunter2!", "correct horse battery staple", "pässwörd 🔐", "x".repeat(128)];
  const scrypt = [];
  for (const password of passwords) {
    const stored = await shareLinks.hashSharePassword(password);
    assert(await shareLinks.verifySharePassword(password, stored), `scrypt verify ${password}`);
    assert(!(await shareLinks.verifySharePassword(`${password}?`, stored)), `scrypt reject ${password}`);
    scrypt.push({ password, stored });
  }

  const passwordHash = scrypt[0].stored;
  const grantCookies = [
    { id: "clx0link000001", token: shareTokens[0].hash, passwordHash: null },
    { id: "clx0link000002", token: shareTokens[1].hash, passwordHash },
  ].map((link) => ({
    ...link,
    name: shareLinks.grantCookieName(link.id),
    value: shareLinks.grantCookieValue(link),
  }));

  const unlockCookies = [
    { id: "0b9f6a3e-6f1c-4b43-9a59-1f9a2c0d7e11", accessPasswordHash: null },
    { id: "5c2d8e7a-1b3f-4e6d-8a9c-2f4b6d8e0a13", accessPasswordHash: passwordHash },
  ].map((file) => ({
    ...file,
    name: filePassword.fileUnlockCookieName(file.id),
    value: filePassword.fileUnlockCookieValue(file),
  }));

  /** Same composition `issueShareOtp` stores under `share:otp:<linkId>`. */
  const otps = [
    { linkId: "clx0link000001", code: "000000" },
    { linkId: "clx0link000002", code: "482913" },
  ].map((o) => ({ ...o, hash: shareLinks.hashShareToken(`${o.linkId}:${o.code}`) }));

  const plaintexts = ["ya29.a0AfH6SMBx-google-access-token", "1//0g-refresh-token_ü", ""];
  const versionedKey = { keys: new Map([[1, SECRET]]), currentVersion: 1 };
  const oauthTokens = [];
  for (const plaintext of plaintexts) {
    const bare = await symmetricEncrypt({ key: SECRET, data: plaintext });
    const enveloped = await symmetricEncrypt({ key: versionedKey, data: plaintext });
    assert((await symmetricDecrypt({ key: SECRET, data: bare })) === plaintext, "xchacha bare");
    assert((await symmetricDecrypt({ key: versionedKey, data: enveloped })) === plaintext, "xchacha envelope");
    oauthTokens.push({ plaintext, bare, enveloped });
  }

  const shareEmailInputs = [
    {
      senderName: "Alex Doe",
      itemName: "Q4 report.pdf",
      kind: "FILE" as const,
      url: "https://cloud.example.com/s/abc_DEF-123",
      message: "Here is the report.\nSee page 3.",
      expiresAt: "2026-12-24T18:30:05.000Z",
      maxViews: 1,
      requireOtp: true,
    },
    {
      senderName: "  <b>Mallory</b> & \"friends\" 'quoted'  ",
      itemName: "Photos\u0007\r\n2026 ✨",
      kind: "FOLDER" as const,
      url: "https://cloud.example.com/s/x?y=<1>&z=\"2\"",
      message: null,
      expiresAt: null,
      maxViews: 5,
      requireOtp: false,
    },
    {
      senderName: "😀".repeat(50),
      itemName: "Inbox",
      kind: "REQUEST" as const,
      url: "http://localhost:3000/s/req",
      message: "\u0000Please upload\u001fyour files ",
      expiresAt: "2027-01-01T00:00:00.000Z",
      maxViews: null,
      requireOtp: false,
    },
  ];
  const shareEmails = shareEmailInputs.map((input) => ({
    input,
    output: email.shareLinkEmail({
      ...input,
      expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
    }),
  }));

  const otpEmails = [
    { code: "482913", itemName: "Q4 report.pdf" },
    { code: "000000", itemName: "<script>\talert(1)</script>" },
  ].map((input) => ({ input, output: email.shareOtpEmail(input.code, input.itemName) }));

  const fixture = {
    generatedBy: "tests/helpers/generate-rust-fixtures.ts",
    secret: SECRET,
    sessionCookies,
    shareTokens,
    scrypt,
    grantCookies,
    unlockCookies,
    otps,
    oauthTokens,
    shareEmails,
    otpEmails,
  };

  const out = resolve(import.meta.dir, "../../backend/fixtures/crypto.json");
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify(fixture, null, 2)}\n`);
  console.log(`wrote ${out}`);
}

main().then(
  () => process.exit(0),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
