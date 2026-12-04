import { beforeAll, describe, expect, it } from "vitest";
import { search } from "@/actions/search";
import { addTag } from "@/actions/tags";
import { addMention } from "@/actions/mentions";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { currentSearchEpoch, invalidateUserSearchCache, searchFiles } from "@/lib/search";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { grantFile, setFileFlags } from "../../../helpers/platform-files";

let owner: TestUser;
let stranger: TestUser;
let grantee: TestUser;
let admin: TestUser;
let superadmin: TestUser;

const files: Record<string, string> = {};

async function names(user: TestUser, payload: Record<string, unknown>): Promise<string[]> {
  actAs(user);
  const page = expectOk(await search(payload));
  return page.results.map((r) => r.displayName).sort();
}

beforeAll(async () => {
  owner = await createUser({ username: "searchowner" });
  stranger = await createUser();
  grantee = await createUser();
  admin = await createUser({ role: "ADMIN" });
  superadmin = await createUser({ role: "SUPERADMIN" });

  actAs(owner);
  files.budget = (await uploadFile({ name: "Quarterly Budget Review.txt" })).id;
  files.public = (await uploadFile({ name: "Public Budget Summary.txt", visibility: "PUBLIC" })).id;
  files.restricted = (await uploadFile({ name: "Restricted Budget Memo.txt", visibility: "PUBLIC" })).id;
  files.percent = (await uploadFile({ name: "100% done.txt" })).id;
  files.image = (await uploadFile({ name: "team roster.csv", mimeType: "text/csv", content: "name,role;ada,lead" })).id;
  files.trashed = (await uploadFile({ name: "Trashed Budget.txt", visibility: "PUBLIC" })).id;
  files.expired = (await uploadFile({ name: "Expired Budget.txt", visibility: "PUBLIC" })).id;

  await setFileFlags(files.restricted, { isMentionRestricted: true });
  await setFileFlags(files.trashed, { deletedAt: new Date() });
  await db.file.update({ where: { id: files.expired }, data: { expiresAt: new Date(Date.now() - 60_000) } });
  await grantFile(files.budget, grantee.id, "VIEWER");
  actAs(owner);
  expectOk(await addTag({ fileId: files.budget, value: "finance" }));
  expectOk(await addTag({ fileId: files.public, value: "finance" }));
  expectOk(await addTag({ fileId: files.public, value: "annual" }));
  await db.file.update({ where: { id: files.image }, data: { createdAt: new Date("2025-06-15T12:00:00Z") } });
  await invalidateUserSearchCache();
});

describe("actions/search", () => {
  it("requires a session and validates the payload", async () => {
    actAsAnonymous();
    expectErr(await search({ query: "budget" }), "UNAUTHORIZED");
    actAs(owner);
    expectErr(await search({ query: "x".repeat(257) }), "BAD_REQUEST");
    expectErr(await search({ filters: { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) } }), "BAD_REQUEST");
    expectErr(await search({ cursor: "c".repeat(1025) }), "BAD_REQUEST");
    expectErr(await search({ query: 42 }), "BAD_REQUEST");
  });

  it("matches word prefixes through the search vector", async () => {
    expect(await names(owner, { query: "budg" })).toEqual([
      "Public Budget Summary.txt",
      "Quarterly Budget Review.txt",
      "Restricted Budget Memo.txt",
    ]);
    expect(await names(owner, { query: "quarterly review" })).toEqual(["Quarterly Budget Review.txt"]);
  });

  it("matches tags (with or without #) and mentioned usernames", async () => {
    expect(await names(owner, { query: "#annual" })).toEqual(["Public Budget Summary.txt"]);
    expect(await names(owner, { query: "finance" })).toEqual(["Public Budget Summary.txt", "Quarterly Budget Review.txt"]);

    actAs(owner);
    expectOk(await addMention({ fileId: files.image, mentionedUserId: grantee.id }));
    expect(await names(owner, { query: `@${grantee.username}` })).toEqual(["team roster.csv"]);
  });

  it("treats tsquery operators literally and falls back to a name match", async () => {
    expect(await names(owner, { query: "%" })).toEqual(["100% done.txt"]);
    // "!" and "|" are stripped, not negation / OR: every word must match.
    expect(await names(owner, { query: "budget & !public" })).toEqual(["Public Budget Summary.txt"]);
    expect(await names(owner, { query: "budget | public" })).toEqual(["Public Budget Summary.txt"]);
  });

  it("scopes results to readable, live files for each kind of caller", async () => {
    // Stranger: public, non-restricted only. Trashed/expired never show.
    expect(await names(stranger, { query: "budget" })).toEqual(["Public Budget Summary.txt"]);
    // Grantee: plus the shared private file.
    expect(await names(grantee, { query: "budget" })).toEqual(["Public Budget Summary.txt", "Quarterly Budget Review.txt"]);
    // Superadmin: everything live.
    expect(await names(superadmin, { query: "budget" })).toEqual([
      "Public Budget Summary.txt",
      "Quarterly Budget Review.txt",
      "Restricted Budget Memo.txt",
    ]);
    // System ADMIN gains unowned files, not other users' private ones.
    expect(await names(admin, { query: "budget" })).toEqual(["Public Budget Summary.txt"]);
    await db.file.update({ where: { id: files.budget }, data: { ownerId: null } });
    await invalidateUserSearchCache();
    expect(await names(admin, { query: "budget" })).toEqual(["Public Budget Summary.txt", "Quarterly Budget Review.txt"]);
    await db.file.update({ where: { id: files.budget }, data: { ownerId: owner.id } });
    await invalidateUserSearchCache();
  });

  it("shows a mention-restricted public file only to mentioned users", async () => {
    actAs(owner);
    expectOk(await addMention({ fileId: files.restricted, mentionedUserId: stranger.id }));
    expect(await names(stranger, { query: "memo" })).toEqual(["Restricted Budget Memo.txt"]);
  });

  it("applies uploader, mime type, tag and date filters", async () => {
    expect(await names(superadmin, { filters: { mimeType: "text/csv" } })).toEqual(["team roster.csv"]);
    expect(await names(superadmin, { query: "budget", filters: { uploaderId: stranger.id } })).toEqual([]);
    expect(await names(superadmin, { filters: { tags: ["finance", "annual"] } })).toEqual(["Public Budget Summary.txt"]);
    expect(await names(superadmin, { filters: { dateRange: { end: "2025-12-31T00:00:00Z" } } })).toEqual(["team roster.csv"]);
    expect(
      await names(superadmin, { filters: { uploaderId: owner.id, dateRange: { start: "2026-01-01T00:00:00Z" }, mimeType: "text/csv" } }),
    ).toEqual([]);
  });

  it("returns result rows without storage keys or tokens", async () => {
    actAs(owner);
    const [row] = expectOk(await search({ query: "quarterly" })).results;
    expect(row).toMatchObject({
      id: files.budget,
      owner: { id: owner.id, username: "searchowner" },
      tags: ["finance"],
      hasPassword: false,
      deletedAt: null,
    });
    expect(row).not.toHaveProperty("objectKey");
    expect(row).not.toHaveProperty("permanentUrlToken");
    expect(row).not.toHaveProperty("accessPasswordHash");
  });

  it("serves cached pages until the global epoch is bumped", async () => {
    const before = await currentSearchEpoch();
    expect(await names(owner, { query: "percent-free-query-quarterly" })).toEqual([]);
    expect(await names(owner, { query: "quarterly" })).toEqual(["Quarterly Budget Review.txt"]);
    await db.file.update({ where: { id: files.budget }, data: { displayName: "Renamed Annual Plan.txt" } });
    // Cached: still the old name.
    expect(await names(owner, { query: "quarterly" })).toEqual(["Quarterly Budget Review.txt"]);
    await invalidateUserSearchCache();
    expect(Number(await currentSearchEpoch())).toBe(Number(before) + 1);
    // The search vector is stale (rename did not refresh it) but the row's
    // current name is what the page shows.
    expect(await names(owner, { query: "quarterly" })).toEqual(["Renamed Annual Plan.txt"]);
    const keys = await redis.keys(`search:${owner.id}:*`);
    expect(keys.length).toBeGreaterThan(0);
    await db.file.update({ where: { id: files.budget }, data: { displayName: "Quarterly Budget Review.txt" } });
    await invalidateUserSearchCache();
  });
});

describe("lib/search keyset pagination", () => {
  it("pages over more than 50 matches without gaps or repeats, ranked and unranked", async () => {
    const pager = await createUser();
    actAs(pager);
    for (let i = 0; i < 53; i++) await uploadFile({ name: `pagination sample ${i}.txt` });
    const user = { id: pager.id, role: "VIEWER" };
    // Other users' PUBLIC files are readable too; keep the count exact.
    const mine = { uploaderId: pager.id };

    for (const query of ["", "pagination"]) {
      const first = await searchFiles(user, query, mine);
      expect(first.results).toHaveLength(50);
      expect(first.nextCursor).toEqual(expect.any(String));
      const second = await searchFiles(user, query, mine, { cursor: first.nextCursor });
      expect(second.results).toHaveLength(3);
      expect(second.nextCursor).toBeNull();
      const ids = new Set([...first.results, ...second.results].map((r) => r.id));
      expect(ids.size).toBe(53);
    }

    // A cursor from the unranked listing is ignored by a ranked query (and junk is ignored).
    const unranked = await searchFiles(user, "", mine);
    const mixed = await searchFiles(user, "pagination", mine, { cursor: unranked.nextCursor });
    expect(mixed.results).toHaveLength(50);
    expect((await searchFiles(user, "", mine, { cursor: "not-base64-json" })).results).toHaveLength(50);
  });
});
