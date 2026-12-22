/**
 * Fixture discovery: read-only lookups of the snapshot database by the names `scripts/seed.ts`
 * gives its rows, so the request set carries real ids. Both replay targets run on copies of the
 * same snapshot, so these ids are valid on both.
 *
 * Only SELECTs run here. Missing rows are not an error: entries that need them are skipped and
 * listed in the coverage report.
 */

import { createHmac } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";

import type { RecordConfig } from "./config";

export type Fixtures = Record<string, string>;

/** Seed user keys (scripts/seed.ts `USERS`). */
const USERNAMES = {
  raka: "raka",
  sinta: "sinta.dewi",
  marcus: "marcus.lee",
  nadia: "nadia.rahman",
  yuki: "yuki.tanaka",
  dimas: "dimas.saputra",
  putri: "putri.ayu",
  alex: "alex.morgan",
  lina: "lina.chen",
  oliver: "oliver.grant",
};

/** Seed files by ref, looked up by display name (and soft-delete state). */
const FILES: Record<string, { name: string; deleted?: boolean }> = {
  welcome: { name: "Welcome to Anticloud.md" },
  handbook: { name: "Employee Handbook.md" },
  reviewGuide: { name: "Performance Review Guidelines.md" },
  launchDeck: { name: "Q4 Launch Deck.pptx" },
  launchBrief: { name: "Q4 Launch - Campaign Brief (final).md" },
  hero: { name: "hero-mountains.jpg" },
  desk: { name: "desk-flatlay.jpg" },
  laptop: { name: "workspace-laptop.jpg" },
  bunny: { name: "Big Buck Bunny - clip.mp4" },
  attention: { name: "Attention Is All You Need (Vaswani et al., 2017).pdf" },
  svgLogo: { name: "logo-mark.svg" },
  newsletter: { name: "Northwind Monthly - November 2026.html" },
  nist: { name: "NIST SP 800-63B - Digital Identity Guidelines.pdf" },
  nda: { name: "Signed NDA - Acme Logistics.pdf" },
  revenue: { name: "Revenue by Region 2026.csv" },
  minutes: { name: "Platform weekly sync - minutes.txt" },
  legacy: { name: "legacy-build-notes.txt" },
  wristband: { name: "Event wristband proofs.jpg" },
  todo: { name: "todo.md" },
  untitled: { name: "Untitled spreadsheet.csv", deleted: true },
  oldLogo: { name: "old-logo-draft.webp", deleted: true },
};

const GROUPS = ["All Staff", "Leadership", "Engineering", "Marketing", "Finance", "Design"];

/** Seed share links by label. */
const LINKS: Record<string, string> = {
  agencyReview: "Agency review",
  ndaLink: "Acme - signed NDA",
  pressKit: "Press kit",
  clientDrop: "Client asset drop",
  research: "Research paper",
  teaser: "Teaser for partner",
  oneTime: "One-time download",
  oldBudget: "Old budget preview",
  wrongRecipient: "Wrong recipient",
};

function key(s: string): string {
  return s.replace(/[^A-Za-z0-9]+(.)?/g, (_m, c: string | undefined) => (c ? c.toUpperCase() : "")).replace(/^./, (c) => c.toLowerCase());
}

export async function discoverFixtures(config: RecordConfig): Promise<Fixtures> {
  const db = new PrismaClient({ adapter: new PrismaPg(config.databaseUrl) });
  const fx: Fixtures = {};
  const one = async <T>(sql: TemplateStringsArray, ...values: unknown[]): Promise<T | undefined> =>
    (await db.$queryRaw<T[]>(sql, ...values))[0];
  try {
    for (const [k, username] of Object.entries(USERNAMES)) {
      const row = await one<{ id: string }>`SELECT id FROM "user" WHERE username = ${username}`;
      if (row) fx[`user.${k}`] = row.id;
    }

    for (const [ref, spec] of Object.entries(FILES)) {
      const row = spec.deleted
        ? await one<{ id: string; token: string | null }>`SELECT id, "permanentUrlToken" AS token FROM file WHERE "displayName" = ${spec.name} AND "deletedAt" IS NOT NULL ORDER BY "createdAt" LIMIT 1`
        : await one<{ id: string; token: string | null }>`SELECT id, "permanentUrlToken" AS token FROM file WHERE "displayName" = ${spec.name} AND "deletedAt" IS NULL ORDER BY "createdAt" LIMIT 1`;
      if (!row) continue;
      fx[`file.${ref}`] = row.id;
      if (row.token) fx[`file.${ref}.permanentToken`] = row.token;
    }

    const versioned = await one<{ fileId: string; versionId: string }>`
      SELECT v."fileId", v.id AS "versionId" FROM file_version v JOIN file f ON f.id = v."fileId"
      WHERE f."deletedAt" IS NULL ORDER BY v."createdAt" LIMIT 1`;
    if (versioned) {
      fx["file.versioned"] = versioned.fileId;
      fx["version.any"] = versioned.versionId;
    }
    const derivative = await one<{ id: string }>`SELECT id FROM file WHERE "derivedFromId" IS NOT NULL AND "deletedAt" IS NULL LIMIT 1`;
    if (derivative) fx["file.derivative"] = derivative.id;
    const quarantined = await one<{ id: string }>`SELECT id FROM file WHERE "scanStatus" = 'INFECTED' LIMIT 1`;
    if (quarantined) fx["file.infected"] = quarantined.id;

    for (const name of GROUPS) {
      const row = await one<{ id: string }>`SELECT id FROM "group" WHERE name = ${name}`;
      if (row) fx[`group.${key(name)}`] = row.id;
    }

    for (const [k, label] of Object.entries(LINKS)) {
      const row = await one<{ id: string; token: string; nonce: string | null }>`
        SELECT id, token, "tokenNonce" AS nonce FROM share_link WHERE label = ${label} ORDER BY "createdAt" LIMIT 1`;
      if (!row) continue;
      fx[`link.${k}`] = row.id;
      /** Nonce links store only a digest; their URL token needs the snapshot's secret. */
      if (!row.nonce) fx[`link.${k}.token`] = row.token;
      else if (config.betterAuthSecret) {
        fx[`link.${k}.token`] = createHmac("sha256", config.betterAuthSecret).update(`share-token:${row.nonce}`).digest("base64url");
      }
    }

    const folderShare = await one<{ id: string; path: string }>`
      SELECT p.id, f.path FROM folder_permission p JOIN folder f ON f.id = p."folderId" ORDER BY p."createdAt" LIMIT 1`;
    if (folderShare) {
      fx["folderShare.any"] = folderShare.id;
      fx["folderShare.path"] = folderShare.path;
    }
    const tag = await one<{ value: string; fileId: string }>`
      SELECT t.value, ft."fileId" FROM tag t JOIN file_tag ft ON ft."tagId" = t.id ORDER BY t.value LIMIT 1`;
    if (tag) {
      fx["tag.value"] = tag.value;
      fx["tag.file"] = tag.fileId;
    }
    const notification = await one<{ id: string }>`
      SELECT id FROM notification WHERE "userId" = ${fx["user.nadia"] ?? ""} ORDER BY "createdAt" LIMIT 1`;
    if (notification) fx["notification.viewer"] = notification.id;

    const archive = await one<{ id: string }>`
      SELECT id FROM job WHERE type = 'BULK_ARCHIVE' AND status = 'COMPLETED' ORDER BY "createdAt" LIMIT 1`;
    if (archive) fx["job.archive"] = archive.id;
    const dead = await one<{ id: string }>`SELECT id FROM job WHERE status = 'DEAD_LETTER' ORDER BY "createdAt" LIMIT 1`;
    if (dead) fx["job.dead"] = dead.id;
    const anyJob = await one<{ id: string }>`SELECT id FROM job ORDER BY "createdAt" LIMIT 1`;
    if (anyJob) fx["job.any"] = anyJob.id;
  } finally {
    await db.$disconnect();
  }
  return fx;
}
