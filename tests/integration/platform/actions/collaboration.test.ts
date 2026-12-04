import { beforeAll, describe, expect, it } from "vitest";
import { addMention, removeMention } from "@/actions/mentions";
import { getCurrentNote, getNoteHistory, saveNote } from "@/actions/notes";
import { addTag, removeTag } from "@/actions/tags";
import { db } from "@/lib/db";
import { redis } from "@/lib/redis";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { grantFile, setFileFlags } from "../../../helpers/platform-files";

let owner: TestUser;
let editor: TestUser;
let viewerGrant: TestUser;
let manager: TestUser;
let stranger: TestUser;
let sysAdmin: TestUser;
let superadmin: TestUser;
let guestEditor: TestUser;

beforeAll(async () => {
  owner = await createUser({ name: "Olive Owner" });
  editor = await createUser({ name: "Eddie Editor" });
  viewerGrant = await createUser({ name: "Vera Viewer" });
  manager = await createUser({ name: "Max Manager" });
  stranger = await createUser();
  sysAdmin = await createUser({ role: "ADMIN" });
  superadmin = await createUser({ role: "SUPERADMIN" });
  guestEditor = await createUser({ role: "GUEST" });
});

/** A private file of `owner` shared with the standard cast. */
async function sharedFile(opts: { visibility?: "PRIVATE" | "PUBLIC"; name?: string } = {}) {
  actAs(owner);
  const file = await uploadFile({ name: opts.name ?? "plan.txt", visibility: opts.visibility ?? "PRIVATE" });
  await grantFile(file.id, editor.id, "EDITOR");
  await grantFile(file.id, viewerGrant.id, "VIEWER");
  await grantFile(file.id, manager.id, "ADMIN");
  await grantFile(file.id, guestEditor.id, "EDITOR");
  return file;
}

describe("actions/mentions", () => {
  it("rejects anonymous callers and bad payloads", async () => {
    actAsAnonymous();
    expectErr(await addMention({ fileId: "f", mentionedUserId: "u" }), "UNAUTHORIZED");
    expectErr(await removeMention({ fileId: "f", mentionedUserId: "u" }), "UNAUTHORIZED");
    actAs(owner);
    expectErr(await addMention({ fileId: "", mentionedUserId: "u" }), "BAD_REQUEST");
    expectErr(await removeMention({ fileId: "f" } as never), "BAD_REQUEST");
  });

  it("owner mentions a user: row, notification, search vector and audit", async () => {
    const file = await sharedFile({ name: "budget.xlsx" });
    actAs(owner);
    expect(expectOk(await addMention({ fileId: file.id, mentionedUserId: viewerGrant.id }))).toEqual({ success: true });

    const mention = await db.fileMention.findUniqueOrThrow({
      where: { fileId_mentionedUserId: { fileId: file.id, mentionedUserId: viewerGrant.id } },
    });
    expect(mention.addedById).toBe(owner.id);
    const note = await db.notification.findFirstOrThrow({ where: { userId: viewerGrant.id, type: "MENTION" } });
    expect(note).toMatchObject({ fileId: file.id, message: 'Olive Owner mentioned you in "budget.xlsx".' });

    const [{ hit }] = await db.$queryRaw<{ hit: boolean }[]>`
      SELECT "searchVector" @@ to_tsquery('english', ${viewerGrant.username}) AS hit FROM "file" WHERE id = ${file.id}`;
    expect(hit).toBe(true);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "mention.add", targetId: file.id } });
    expect(audit).toMatchObject({ actorId: owner.id, targetType: "file", metadata: { mentionedUserId: viewerGrant.id } });
  });

  it("is idempotent, re-notifies, and refreshes the author", async () => {
    const file = await sharedFile();
    actAs(owner);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: stranger.id }));
    actAs(manager);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: stranger.id }));
    expect(await db.fileMention.count({ where: { fileId: file.id, mentionedUserId: stranger.id } })).toBe(1);
    expect((await db.fileMention.findFirstOrThrow({ where: { fileId: file.id } })).addedById).toBe(manager.id);
    expect(await db.notification.count({ where: { userId: stranger.id, fileId: file.id } })).toBe(2);
  });

  it("does not notify a user who mentions themselves", async () => {
    const file = await sharedFile();
    actAs(owner);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: owner.id }));
    expect(await db.notification.count({ where: { userId: owner.id, fileId: file.id } })).toBe(0);
  });

  it("requires ADMIN on the file: managers, superadmins, admins on public files", async () => {
    const file = await sharedFile();
    for (const who of [editor, viewerGrant, guestEditor, stranger, sysAdmin]) {
      actAs(who);
      expectErr(await addMention({ fileId: file.id, mentionedUserId: stranger.id }), "FORBIDDEN");
      expectErr(await removeMention({ fileId: file.id, mentionedUserId: stranger.id }), "FORBIDDEN");
    }
    actAs(manager);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: editor.id }));
    actAs(superadmin);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: viewerGrant.id }));

    const pub = await sharedFile({ visibility: "PUBLIC" });
    actAs(sysAdmin);
    expectOk(await addMention({ fileId: pub.id, mentionedUserId: stranger.id }));
  });

  it("returns NOT_FOUND for unknown files and users", async () => {
    const file = await sharedFile();
    actAs(owner);
    expectErr(await addMention({ fileId: "missing-file", mentionedUserId: editor.id }), "NOT_FOUND", "File not found");
    expectErr(await addMention({ fileId: file.id, mentionedUserId: "missing-user" }), "NOT_FOUND", "Mentioned user not found");
  });

  it("on a mention-restricted public file, the mention is the access grant and removal revokes it", async () => {
    const file = await sharedFile({ visibility: "PUBLIC" });
    await setFileFlags(file.id, { isMentionRestricted: true });
    actAs(stranger);
    expectErr(await getCurrentNote({ fileId: file.id }), "FORBIDDEN");

    actAs(owner);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: stranger.id }));
    actAs(stranger);
    expect(expectOk(await getCurrentNote({ fileId: file.id }))).toBeNull();

    actAs(owner);
    expectOk(await removeMention({ fileId: file.id, mentionedUserId: stranger.id }));
    expect(await db.fileMention.count({ where: { fileId: file.id, mentionedUserId: stranger.id } })).toBe(0);
    actAs(stranger);
    expectErr(await getCurrentNote({ fileId: file.id }), "FORBIDDEN");

    actAs(owner);
    expectOk(await removeMention({ fileId: file.id, mentionedUserId: stranger.id })); // idempotent
    expect(await db.auditLog.count({ where: { action: "mention.remove", targetId: file.id } })).toBe(2);
  });
});

describe("actions/notes", () => {
  it("rejects anonymous callers and invalid payloads", async () => {
    actAsAnonymous();
    expectErr(await getCurrentNote({ fileId: "f" }), "UNAUTHORIZED");
    expectErr(await saveNote({ fileId: "f", body: "x" }), "UNAUTHORIZED");
    expectErr(await getNoteHistory({ fileId: "f" }), "UNAUTHORIZED");
    actAs(owner);
    expectErr(await getCurrentNote({ fileId: "" }), "BAD_REQUEST");
    expectErr(await saveNote({ fileId: "f", body: "x".repeat(100_001) }), "BAD_REQUEST");
    expectErr(await getNoteHistory({ fileId: "f", limit: 0 }), "BAD_REQUEST");
    expectErr(await getNoteHistory({ fileId: "f", limit: 101 }), "BAD_REQUEST");
  });

  it("returns null before any note and NOT_FOUND for an unknown file", async () => {
    const file = await sharedFile();
    actAs(viewerGrant);
    expect(expectOk(await getCurrentNote({ fileId: file.id }))).toBeNull();
    expectErr(await getCurrentNote({ fileId: "missing-file" }), "NOT_FOUND");
  });

  it("saves incrementing versions and serves the latest (cached) to any reader", async () => {
    const file = await sharedFile();
    actAs(owner);
    const v1 = expectOk(await saveNote({ fileId: file.id, body: "first draft" }));
    expect(v1).toMatchObject({ version: 1, body: "first draft", authorId: owner.id, authorName: "Olive Owner" });
    actAs(editor);
    const v2 = expectOk(await saveNote({ fileId: file.id, body: "editor tweak" }));
    expect(v2.version).toBe(2);

    const cached = JSON.parse((await redis.get(`note:${file.id}`))!);
    expect(cached).toMatchObject({ version: 2, body: "editor tweak" });
    expect(await redis.ttl(`note:${file.id}`)).toBeGreaterThan(0);

    actAs(viewerGrant);
    const current = expectOk(await getCurrentNote({ fileId: file.id }))!;
    expect(current).toMatchObject({ version: 2, body: "editor tweak", authorName: "Eddie Editor" });
    expect(current.createdAt).toBeInstanceOf(Date);

    // Cache miss falls back to the database and re-warms the cache.
    await redis.del(`note:${file.id}`);
    expect(expectOk(await getCurrentNote({ fileId: file.id }))!.version).toBe(2);
    expect(await redis.exists(`note:${file.id}`)).toBe(1);

    // A blank body is a valid clear.
    actAs(owner);
    expect(expectOk(await saveNote({ fileId: file.id, body: "" })).version).toBe(3);
  });

  it("notifies the owner when a collaborator edits, not when the owner does, and audits", async () => {
    const file = await sharedFile({ name: "roadmap.md" });
    actAs(owner);
    expectOk(await saveNote({ fileId: file.id, body: "mine" }));
    expect(await db.notification.count({ where: { userId: owner.id, fileId: file.id } })).toBe(0);
    actAs(editor);
    expectOk(await saveNote({ fileId: file.id, body: "theirs" }));
    const n = await db.notification.findFirstOrThrow({ where: { userId: owner.id, fileId: file.id } });
    expect(n).toMatchObject({ type: "NOTE", message: 'Eddie Editor edited the note on "roadmap.md".' });
    const audits = await db.auditLog.findMany({ where: { action: "note.save", targetId: file.id }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => [a.actorId, a.metadata])).toEqual([
      [owner.id, { version: 1 }],
      [editor.id, { version: 2 }],
    ]);
  });

  it("indexes the latest note body for search", async () => {
    const file = await sharedFile();
    actAs(owner);
    expectOk(await saveNote({ fileId: file.id, body: "quarterly xylophone inventory" }));
    const [{ hit }] = await db.$queryRaw<{ hit: boolean }[]>`
      SELECT "searchVector" @@ to_tsquery('english', 'xylophone') AS hit FROM "file" WHERE id = ${file.id}`;
    expect(hit).toBe(true);
  });

  it("only contributors may save: EDITOR+, managers, mentioned users", async () => {
    const file = await sharedFile();
    actAs(viewerGrant);
    expectErr(await saveNote({ fileId: file.id, body: "x" }), "FORBIDDEN", /Only collaborators/);
    // System GUESTs are capped at VIEWER even with an EDITOR grant.
    actAs(guestEditor);
    expectErr(await saveNote({ fileId: file.id, body: "x" }), "FORBIDDEN", /Only collaborators/);
    actAs(stranger);
    expectErr(await saveNote({ fileId: file.id, body: "x" }), "FORBIDDEN");
    actAs(sysAdmin);
    expectErr(await saveNote({ fileId: file.id, body: "x" }), "FORBIDDEN");

    actAs(manager);
    expectOk(await saveNote({ fileId: file.id, body: "manager" }));
    actAs(superadmin);
    expectOk(await saveNote({ fileId: file.id, body: "super" }));

    actAs(owner);
    expectOk(await addMention({ fileId: file.id, mentionedUserId: viewerGrant.id }));
    actAs(viewerGrant);
    expectOk(await saveNote({ fileId: file.id, body: "mentioned viewer" }));
  });

  it("refuses to save on a read-only file", async () => {
    const file = await sharedFile();
    await setFileFlags(file.id, { isReadOnly: true });
    actAs(owner);
    expectErr(await saveNote({ fileId: file.id, body: "x" }), "READ_ONLY");
    expect(await db.fileNote.count({ where: { fileId: file.id } })).toBe(0);
  });

  it("history is newest first, limited, and restricted to ADMIN on the file", async () => {
    const file = await sharedFile();
    actAs(owner);
    for (const body of ["a", "b", "c"]) expectOk(await saveNote({ fileId: file.id, body }));

    actAs(manager);
    expect(expectOk(await getNoteHistory({ fileId: file.id })).map((n) => n.body)).toEqual(["c", "b", "a"]);
    expect(expectOk(await getNoteHistory({ fileId: file.id, limit: 2 })).map((n) => n.version)).toEqual([3, 2]);
    actAs(superadmin);
    expect(expectOk(await getNoteHistory({ fileId: file.id }))).toHaveLength(3);

    for (const who of [editor, viewerGrant, stranger]) {
      actAs(who);
      expectErr(await getNoteHistory({ fileId: file.id }), "FORBIDDEN");
    }
  });
});

describe("actions/tags", () => {
  it("rejects anonymous callers and invalid tags", async () => {
    actAsAnonymous();
    expectErr(await addTag({ fileId: "f", value: "x" }), "UNAUTHORIZED");
    expectErr(await removeTag({ fileId: "f", value: "x" }), "UNAUTHORIZED");
    actAs(owner);
    expectErr(await addTag({ fileId: "f", value: "" }), "BAD_REQUEST");
    expectErr(await addTag({ fileId: "f", value: "has space" }), "BAD_REQUEST", /letters, numbers/);
    expectErr(await addTag({ fileId: "f", value: "x".repeat(65) }), "BAD_REQUEST");
    expectErr(await removeTag({ fileId: "f", value: "" }), "BAD_REQUEST");
  });

  it("adds a lowercased tag idempotently, indexes it, bumps the suggestion epoch and audits", async () => {
    const file = await sharedFile();
    const epochBefore = Number((await redis.get("tags:epoch")) ?? 0);
    actAs(editor);
    expectOk(await addTag({ fileId: file.id, value: "Q3-Finance" }));
    expectOk(await addTag({ fileId: file.id, value: "q3-finance" }));

    const tags = await db.fileTag.findMany({ where: { fileId: file.id }, include: { tag: true } });
    expect(tags.map((t) => t.tag.value)).toEqual(["q3-finance"]);
    expect(Number(await redis.get("tags:epoch"))).toBeGreaterThan(epochBefore);
    const [{ hit }] = await db.$queryRaw<{ hit: boolean }[]>`
      SELECT "searchVector" @@ plainto_tsquery('english', 'finance') AS hit FROM "file" WHERE id = ${file.id}`;
    expect(hit).toBe(true);
    expect(await db.auditLog.count({ where: { action: "tag.add", targetId: file.id, actorId: editor.id } })).toBe(2);
  });

  it("removes a tag but keeps the Tag row; removing an unknown tag is a no-op", async () => {
    const file = await sharedFile();
    actAs(owner);
    expectOk(await addTag({ fileId: file.id, value: "keepme" }));
    expectOk(await removeTag({ fileId: file.id, value: "KEEPME" }));
    expect(await db.fileTag.count({ where: { fileId: file.id } })).toBe(0);
    expect(await db.tag.count({ where: { value: "keepme" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "tag.remove", targetId: file.id } })).toBe(1);

    expect(expectOk(await removeTag({ fileId: file.id, value: "never-existed" }))).toEqual({ success: true });
    expect(await db.auditLog.count({ where: { action: "tag.remove", targetId: file.id } })).toBe(1);
  });

  it("only contributors may tag; read-only files are refused", async () => {
    const file = await sharedFile();
    for (const who of [viewerGrant, guestEditor, stranger, sysAdmin]) {
      actAs(who);
      expectErr(await addTag({ fileId: file.id, value: "nope" }), "FORBIDDEN");
      expectErr(await removeTag({ fileId: file.id, value: "nope" }), "FORBIDDEN");
    }
    actAs(manager);
    expectOk(await addTag({ fileId: file.id, value: "ok" }));

    await setFileFlags(file.id, { isReadOnly: true });
    actAs(owner);
    expectErr(await addTag({ fileId: file.id, value: "late" }), "READ_ONLY");
    expectErr(await removeTag({ fileId: file.id, value: "ok" }), "READ_ONLY");
    expectErr(await addTag({ fileId: "missing-file", value: "x" }), "NOT_FOUND");
  });
});
