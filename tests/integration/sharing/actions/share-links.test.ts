import { beforeAll, describe, expect, it } from "vitest";
import {
  createShareLink,
  getShareLinkActivity,
  listShareLinks,
  openShareLink,
  regenerateShareLink,
  revokeShareLink,
  updateShareLink,
  type ShareLinkItem,
} from "@/actions/share-links";
import { createFolder, shareFolder } from "@/actions/folders";
import { grantFileRole } from "@/actions/roles";
import { setMentionRestricted } from "@/actions/file-config";
import { db } from "@/lib/db";
import { getShareAccess, grantCookieName, resolveShareLink } from "@/lib/share-links";
import {
  actAs,
  actAsAnonymous,
  createUser,
  expectErr,
  expectOk,
  getRequestState,
  uploadFile,
  type TestUser,
} from "../../../helpers";
import { auditRows, fromIp, HOUR, isoIn, tokenOf } from "../../../helpers/sharing-helpers";

let superadmin: TestUser;
let admin: TestUser;
let owner: TestUser;
let viewer: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  [superadmin, admin, owner, viewer, stranger] = await Promise.all([
    createUser({ role: "SUPERADMIN" }),
    createUser({ role: "ADMIN" }),
    createUser({ name: "Link Owner" }),
    createUser(),
    createUser(),
  ]);
});

async function ownFile(visibility: "PUBLIC" | "PRIVATE" = "PRIVATE") {
  actAs(owner);
  return uploadFile({ name: "linked.txt", visibility });
}

async function fileLink(controls: Record<string, unknown> = {}) {
  const file = await ownFile();
  const item = expectOk(await createShareLink({ kind: "FILE", fileId: file.id, ...controls }));
  return { file, item, token: tokenOf(item) };
}

describe("createShareLink", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    expectErr(await createShareLink({ kind: "FILE", fileId: "x" }), "UNAUTHORIZED");
  });

  it("creates a FILE link with defaults, an origin URL and an audit entry", async () => {
    const file = await ownFile();
    const item = expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    expect(item).toMatchObject({
      kind: "FILE",
      label: null,
      folderPath: null,
      expiresAt: null,
      hasPassword: false,
      allowDownload: true,
      maxDownloads: null,
      downloadCount: 0,
      maxViews: null,
      viewCount: 0,
      recipientEmail: null,
      requireOtp: false,
      maxUploadBytes: null,
      allowedExtensions: [],
      maxUploads: null,
      uploadCount: 0,
      revokedAt: null,
      createdBy: "Link Owner",
    });
    expect(item.url.startsWith(`${process.env.APP_URL}/s/`)).toBe(true);
    const [audit] = await auditRows("share_link.create", file.id);
    expect(audit).toMatchObject({ actorId: owner.id, targetType: "file" });
    expect(audit.metadata).toMatchObject({ linkId: item.id, kind: "FILE", passwordProtected: false, emailed: false });
  });

  it("stores every control and sanitises the label", async () => {
    const file = await ownFile();
    const expiresAt = isoIn(2 * HOUR);
    const item = expectOk(
      await createShareLink({
        kind: "FILE",
        fileId: file.id,
        label: "  Client\u0007 copy  ",
        expiresAt,
        password: "hunter22",
        maxDownloads: 3,
        maxViews: 5,
        allowDownload: false,
      }),
    );
    expect(item).toMatchObject({
      label: "Client copy",
      expiresAt,
      hasPassword: true,
      maxDownloads: 3,
      maxViews: 5,
      allowDownload: false,
    });
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.passwordHash).toMatch(/^scrypt:/);
    expect(row.passwordHash).not.toContain("hunter22");

    // An empty password means none.
    const none = expectOk(await createShareLink({ kind: "FILE", fileId: file.id, password: "" }));
    expect(none.hasPassword).toBe(false);
  });

  it("validates the payload", async () => {
    const file = await ownFile();
    const base = { kind: "FILE", fileId: file.id };
    expectErr(await createShareLink({ ...base, kind: "BOGUS" }), "BAD_REQUEST");
    expectErr(await createShareLink({ kind: "FILE", fileId: "" }), "BAD_REQUEST");
    expectErr(await createShareLink({ ...base, expiresAt: new Date(Date.now() - 1000).toISOString() }), "BAD_REQUEST", "Expiry must be in the future");
    expectErr(await createShareLink({ ...base, expiresAt: "tomorrow" }), "BAD_REQUEST");
    expectErr(await createShareLink({ ...base, password: "abc" }), "BAD_REQUEST", "Password must be at least 4 characters");
    expectErr(await createShareLink({ ...base, password: "x".repeat(129) }), "BAD_REQUEST");
    expectErr(await createShareLink({ ...base, maxDownloads: 0 }), "BAD_REQUEST");
    expectErr(await createShareLink({ ...base, maxViews: 100_001 }), "BAD_REQUEST");
    expectErr(await createShareLink({ ...base, label: "x".repeat(81) }), "BAD_REQUEST");
    expectErr(await createShareLink({ kind: "FOLDER", folderPath: "/a/../../etc" }), "BAD_REQUEST", "Invalid folder path");
    expect(await db.shareLink.count({ where: { fileId: file.id } })).toBe(0);
  });

  it("requires manage access on the file", async () => {
    const file = await ownFile();
    actAs(owner);
    const editor = await createUser();
    const manager = await createUser();
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: viewer.id, role: "VIEWER" }));
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: editor.id, role: "EDITOR" }));
    expectOk(await grantFileRole({ fileId: file.id, targetUserId: manager.id, role: "ADMIN" }));

    for (const user of [viewer, editor, stranger, admin]) {
      actAs(user);
      expectErr(await createShareLink({ kind: "FILE", fileId: file.id }), "FORBIDDEN");
    }
    for (const user of [manager, superadmin]) {
      actAs(user);
      expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    }
    actAs(owner);
    expectErr(await createShareLink({ kind: "FILE", fileId: "missing" }), "NOT_FOUND");
  });

  it("lets global admins share public files they moderate", async () => {
    const file = await ownFile("PUBLIC");
    actAs(admin);
    expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
  });

  it("refuses mention-restricted and deleted files", async () => {
    const file = await ownFile();
    expectOk(await setMentionRestricted({ fileId: file.id, isMentionRestricted: true }));
    expectErr(await createShareLink({ kind: "FILE", fileId: file.id }), "BAD_REQUEST", "Mention-restricted files cannot be shared by link");

    const gone = await ownFile();
    await db.file.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    expectErr(await createShareLink({ kind: "FILE", fileId: gone.id }), "NOT_FOUND");
  });

  it("caps active links per file at 50 (revoked and expired ones do not count)", async () => {
    const file = await ownFile();
    const first = expectOk(await createShareLink({ kind: "FILE", fileId: file.id, expiresAt: isoIn(HOUR) }));
    for (let i = 1; i < 50; i++) expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    expectErr(await createShareLink({ kind: "FILE", fileId: file.id }), "BAD_REQUEST", "At most 50 active links are allowed here");

    await db.shareLink.update({ where: { id: first.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    const replacement = expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
    expectErr(await createShareLink({ kind: "FILE", fileId: file.id }), "BAD_REQUEST");
    expectOk(await revokeShareLink({ linkId: replacement.id }));
    expectOk(await createShareLink({ kind: "FILE", fileId: file.id }));
  });
});

describe("createShareLink for folders and file requests", () => {
  it("refuses the root folder", async () => {
    actAs(owner);
    expectErr(await createShareLink({ kind: "FOLDER", folderPath: "/" }), "BAD_REQUEST", "Choose a folder other than the root");
  });

  it("creates the Folder row for a legacy folder the caller fully owns", async () => {
    actAs(owner);
    await uploadFile({ folderPath: "/legacy-own/a" });
    expect(await db.folder.findUnique({ where: { path: "/legacy-own" } })).toBeNull();
    const item = expectOk(await createShareLink({ kind: "FOLDER", folderPath: "/legacy-own" }));
    expect(item).toMatchObject({ kind: "FOLDER", folderPath: "/legacy-own" });
    const folder = await db.folder.findUniqueOrThrow({ where: { path: "/legacy-own" } });
    expect(folder).toMatchObject({ name: "legacy-own", ownerId: owner.id });
    const [audit] = await auditRows("share_link.create", "/legacy-own");
    expect(audit.targetType).toBe("folder");
  });

  it("refuses legacy folders with someone else's files and empty legacy paths", async () => {
    actAs(owner);
    await uploadFile({ folderPath: "/legacy-mixed" });
    actAs(stranger);
    await uploadFile({ folderPath: "/legacy-mixed" });
    expectErr(await createShareLink({ kind: "FOLDER", folderPath: "/legacy-mixed" }), "FORBIDDEN", "You cannot share this folder");
    expectErr(await createShareLink({ kind: "FOLDER", folderPath: "/nothing-here" }), "FORBIDDEN");
    // Anyone may upload into an ungoverned path, but only a manager may create the row.
    expectErr(
      await createShareLink({ kind: "REQUEST", folderPath: "/nothing-here" }),
      "FORBIDDEN",
      "Only the folder's manager can create links for it",
    );
    expect(await db.folder.findUnique({ where: { path: "/nothing-here" } })).toBeNull();
  });

  it("lets folder editors create file requests but not folder links", async () => {
    const editor = await createUser();
    actAs(owner);
    expectOk(await createFolder({ parentPath: "/", name: "gov" }));
    expectOk(await shareFolder({ path: "/gov", targetType: "user", targetId: editor.id, role: "EDITOR" }));
    expectOk(await shareFolder({ path: "/gov", targetType: "user", targetId: viewer.id, role: "VIEWER" }));

    actAs(editor);
    expectErr(await createShareLink({ kind: "FOLDER", folderPath: "/gov" }), "FORBIDDEN");
    const request = expectOk(
      await createShareLink({
        kind: "REQUEST",
        folderPath: "/gov",
        maxUploads: 4,
        maxUploadMb: 2,
        allowedExtensions: [".PDF", "jpg", " pdf ", ""],
      }),
    );
    expect(request).toMatchObject({
      kind: "REQUEST",
      folderPath: "/gov",
      maxUploads: 4,
      maxUploadBytes: String(2 * 1024 * 1024),
      allowedExtensions: ["pdf", "jpg"],
      maxDownloads: null,
      maxViews: null,
    });
    expectErr(
      await createShareLink({ kind: "REQUEST", folderPath: "/gov", allowedExtensions: ["tar.gz"] }),
      "BAD_REQUEST",
      "File types must be extensions like pdf or jpg",
    );
    expectErr(await createShareLink({ kind: "REQUEST", folderPath: "/gov", maxUploadMb: 4096 }), "BAD_REQUEST");

    actAs(viewer);
    expectErr(await createShareLink({ kind: "REQUEST", folderPath: "/gov" }), "FORBIDDEN");
    actAs(superadmin);
    expectOk(await createShareLink({ kind: "FOLDER", folderPath: "/gov" }));
  });
});

describe("listShareLinks", () => {
  it("lists a file's links newest first for its managers only", async () => {
    const { file, item } = await fileLink({ label: "one" });
    const second = expectOk(await createShareLink({ kind: "FILE", fileId: file.id, label: "two" }));
    const list = expectOk(await listShareLinks({ fileId: file.id }));
    expect(list.map((l) => l.id)).toEqual([second.id, item.id]);
    expect(list[0].url).toBe(second.url);

    actAs(viewer);
    expectErr(await listShareLinks({ fileId: file.id }), "FORBIDDEN");
    actAsAnonymous();
    expectErr(await listShareLinks({ fileId: file.id }), "UNAUTHORIZED");
    actAs(owner);
    expectErr(await listShareLinks({}), "BAD_REQUEST");
  });

  it("returns nothing for folders without a row, and scopes uploaders to their own requests", async () => {
    const editorA = await createUser();
    const editorB = await createUser();
    actAs(owner);
    expect(expectOk(await listShareLinks({ folderPath: "/no-row-folder", kind: "FOLDER" }))).toEqual([]);
    expectOk(await createFolder({ parentPath: "/", name: "reqs" }));
    for (const e of [editorA, editorB]) {
      expectOk(await shareFolder({ path: "/reqs", targetType: "user", targetId: e.id, role: "EDITOR" }));
    }
    const ownerFolderLink = expectOk(await createShareLink({ kind: "FOLDER", folderPath: "/reqs" }));
    const ownerReq = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/reqs" }));
    actAs(editorA);
    const reqA = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/reqs" }));
    actAs(editorB);
    const reqB = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/reqs" }));

    actAs(owner);
    expect(expectOk(await listShareLinks({ folderPath: "/reqs", kind: "REQUEST" })).map((l) => l.id).sort()).toEqual(
      [ownerReq.id, reqA.id, reqB.id].sort(),
    );
    expect(expectOk(await listShareLinks({ folderPath: "/reqs", kind: "FOLDER" })).map((l) => l.id)).toEqual([ownerFolderLink.id]);

    actAs(editorA);
    expect(expectOk(await listShareLinks({ folderPath: "/reqs", kind: "REQUEST" })).map((l) => l.id)).toEqual([reqA.id]);
    expectErr(await listShareLinks({ folderPath: "/reqs", kind: "FOLDER" }), "FORBIDDEN");
    actAs(stranger);
    expectErr(await listShareLinks({ folderPath: "/reqs", kind: "REQUEST" }), "FORBIDDEN");
  });
});

describe("updateShareLink", () => {
  it("changes only the given controls and audits the changed keys", async () => {
    const { item } = await fileLink({ label: "keep", maxDownloads: 2 });
    const expiresAt = isoIn(3 * HOUR);
    const updated = expectOk(
      await updateShareLink({ linkId: item.id, expiresAt, maxViews: 9, allowDownload: false, maxUploads: 5 }),
    );
    expect(updated).toMatchObject({ label: "keep", maxDownloads: 2, maxViews: 9, allowDownload: false, expiresAt, maxUploads: null });
    const [audit] = await auditRows("share_link.update");
    expect((audit.metadata as { changed: string[] }).changed.sort()).toEqual(["allowDownload", "expiresAt", "maxViews"]);

    const cleared = expectOk(await updateShareLink({ linkId: item.id, expiresAt: null, maxDownloads: null, label: "" }));
    expect(cleared).toMatchObject({ expiresAt: null, maxDownloads: null, label: null });
  });

  it("updates request-only controls on REQUEST links", async () => {
    actAs(owner);
    expectOk(await createFolder({ parentPath: "/", name: "upd-req" }));
    const req = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/upd-req" }));
    const updated = expectOk(
      await updateShareLink({ linkId: req.id, maxUploads: 7, maxUploadMb: 1, allowedExtensions: ["PNG"], maxDownloads: 3 }),
    );
    expect(updated).toMatchObject({ maxUploads: 7, maxUploadBytes: String(1024 * 1024), allowedExtensions: ["png"], maxDownloads: null });
    expect(expectOk(await updateShareLink({ linkId: req.id, maxUploadMb: null })).maxUploadBytes).toBeNull();
  });

  it("sets, changes and clears the password, signing out unlocked browsers", async () => {
    const { item, token } = await fileLink({ password: "first1" });
    actAsAnonymous();
    expect(expectOk(await openShareLink({ token, password: "first1" }))).toEqual({ ok: true });
    const visitor = new Map(getRequestState().cookies);
    expect(await getShareAccess(token)).toMatchObject({ granted: true });

    actAs(owner);
    expect(expectOk(await updateShareLink({ linkId: item.id, password: "second2" })).hasPassword).toBe(true);
    actAsAnonymous();
    getRequestState().cookies = visitor;
    expect(await getShareAccess(token)).toMatchObject({ ok: true, granted: false });
    expect(expectOk(await openShareLink({ token, password: "first1" }))).toEqual({ ok: false, message: "Incorrect password." });

    actAs(owner);
    expect(expectOk(await updateShareLink({ linkId: item.id, password: "" })).hasPassword).toBe(false);
    actAsAnonymous();
    expect(await getShareAccess(token)).toMatchObject({ ok: true, granted: true });
  });

  it("refuses revoked links, non-managers, unknown ids and bad input", async () => {
    const { item } = await fileLink();
    expectErr(await updateShareLink({ linkId: item.id, expiresAt: new Date(0).toISOString() }), "BAD_REQUEST");
    expectErr(await updateShareLink({ linkId: "missing", label: "x" }), "NOT_FOUND");
    actAs(stranger);
    expectErr(await updateShareLink({ linkId: item.id, label: "x" }), "FORBIDDEN");
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: item.id }));
    expectErr(await updateShareLink({ linkId: item.id, label: "x" }), "BAD_REQUEST", "A revoked link cannot be changed");
  });
});

describe("regenerateShareLink", () => {
  it("replaces the URL token and revokes every browser grant", async () => {
    const { item, token } = await fileLink({ maxViews: 10 });
    actAsAnonymous();
    expectOk(await openShareLink({ token }));
    const visitor = new Map(getRequestState().cookies);

    actAs(owner);
    const fresh = expectOk(await regenerateShareLink({ linkId: item.id }));
    expect(fresh.id).toBe(item.id);
    expect(fresh.url).not.toBe(item.url);
    expect(await resolveShareLink(token)).toEqual({ ok: false, reason: "not_found" });

    actAsAnonymous();
    getRequestState().cookies = visitor;
    expect(await getShareAccess(tokenOf(fresh))).toMatchObject({ ok: true, granted: false });
    expect(await auditRows("share_link.regenerate")).toHaveLength(1);
  });

  it("refuses revoked links and non-managers", async () => {
    const { item } = await fileLink();
    actAs(viewer);
    expectErr(await regenerateShareLink({ linkId: item.id }), "FORBIDDEN");
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: item.id }));
    expectErr(await regenerateShareLink({ linkId: item.id }), "BAD_REQUEST", "A revoked link cannot be regenerated");
    expectErr(await regenerateShareLink({}), "BAD_REQUEST");
  });
});

describe("revokeShareLink", () => {
  it("revokes once (idempotent) with a single audit entry", async () => {
    const { item, token, file } = await fileLink();
    expect(expectOk(await revokeShareLink({ linkId: item.id }))).toEqual({ linkId: item.id });
    const revokedAt = (await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).revokedAt;
    expect(revokedAt).not.toBeNull();
    expectOk(await revokeShareLink({ linkId: item.id }));
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).revokedAt).toEqual(revokedAt);
    expect(await auditRows("share_link.revoke", file.id)).toHaveLength(1);
    expect(await resolveShareLink(token)).toEqual({ ok: false, reason: "revoked" });
  });

  it("lets request creators manage their own requests while they may still upload", async () => {
    const editor = await createUser();
    const otherEditor = await createUser();
    actAs(owner);
    expectOk(await createFolder({ parentPath: "/", name: "rev-req" }));
    for (const e of [editor, otherEditor]) {
      expectOk(await shareFolder({ path: "/rev-req", targetType: "user", targetId: e.id, role: "EDITOR" }));
    }
    actAs(editor);
    const req = expectOk(await createShareLink({ kind: "REQUEST", folderPath: "/rev-req" }));
    actAs(otherEditor);
    expectErr(await revokeShareLink({ linkId: req.id }), "FORBIDDEN", "You cannot manage this link");
    actAs(editor);
    expectOk(await updateShareLink({ linkId: req.id, label: "mine" }));

    // Losing upload rights also removes the right to manage the request.
    await db.folderPermission.deleteMany({ where: { userId: editor.id } });
    expectErr(await revokeShareLink({ linkId: req.id }), "FORBIDDEN");
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: req.id }));
  });

  it("treats links whose file is gone as not found for management", async () => {
    const { item, file } = await fileLink();
    await db.shareLink.update({ where: { id: item.id }, data: { fileId: null } });
    expectErr(await revokeShareLink({ linkId: item.id }), "NOT_FOUND");
    void file;
  });
});

describe("getShareLinkActivity", () => {
  it("returns the access log newest first to managers only", async () => {
    const { item, token } = await fileLink({ password: "logme" });
    actAsAnonymous();
    fromIp("198.51.100.9");
    expectOk(await openShareLink({ token, password: "logme" }));

    actAs(owner);
    const activity = expectOk(await getShareLinkActivity({ linkId: item.id }));
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ event: "VIEW", ip: "198.51.100.0/24", userAgent: "Other", detail: null });

    actAs(stranger);
    expectErr(await getShareLinkActivity({ linkId: item.id }), "FORBIDDEN");
    actAs(owner);
    expectErr(await getShareLinkActivity({ linkId: "missing" }), "NOT_FOUND");
  });
});

describe("openShareLink", () => {
  it("answers ungated links without consuming anything", async () => {
    const { item, token } = await fileLink();
    actAsAnonymous();
    expect(expectOk(await openShareLink({ token }))).toEqual({ ok: true });
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.viewCount).toBe(0);
    expect(getRequestState().cookies.size).toBe(0);
  });

  it("rejects bad payloads and unusable links", async () => {
    actAsAnonymous();
    expect(expectOk(await openShareLink({}))).toEqual({ ok: false, message: "Invalid request." });
    expect(expectOk(await openShareLink({ token: "x".repeat(129) }))).toEqual({ ok: false, message: "Invalid request." });
    expect(expectOk(await openShareLink({ token: "nope" }))).toEqual({ ok: false, message: "This link is no longer available." });

    const { item, token } = await fileLink({ password: "pw12" });
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: item.id }));
    actAsAnonymous();
    expect(expectOk(await openShareLink({ token, password: "pw12" }))).toEqual({ ok: false, message: "This link is no longer available." });
  });

  it("unlocks a password link, counts one view, logs it and notifies the owner", async () => {
    const { item, token, file } = await fileLink({ password: "pw12", label: "Pw link" });
    actAsAnonymous();
    expect(expectOk(await openShareLink({ token }))).toEqual({ ok: false, message: "Incorrect password." });
    expect(expectOk(await openShareLink({ token, password: "pw13" }))).toEqual({ ok: false, message: "Incorrect password." });
    const failures = await auditRows("share_link.unlock_failed", file.id);
    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatchObject({ actorId: null, targetType: "file" });

    expect(expectOk(await openShareLink({ token, password: "pw12" }))).toEqual({ ok: true });
    expect(getRequestState().cookies.has(grantCookieName(item.id))).toBe(true);
    const row = await db.shareLink.findUniqueOrThrow({ where: { id: item.id } });
    expect(row.viewCount).toBe(1);
    expect(await db.shareLinkAccess.count({ where: { linkId: item.id, event: "VIEW" } })).toBe(1);
    const notes = await db.notification.findMany({ where: { userId: owner.id, message: { contains: '"Pw link" was opened' } } });
    expect(notes).toHaveLength(1);

    // Already granted: no second view is consumed.
    expect(expectOk(await openShareLink({ token, password: "wrong" }))).toEqual({ ok: true });
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).viewCount).toBe(1);
  });

  it("enforces maxViews across browsers while the opener keeps access", async () => {
    const { item, token } = await fileLink({ maxViews: 1 });
    actAsAnonymous();
    expect(expectOk(await openShareLink({ token }))).toEqual({ ok: true });
    const opener = new Map(getRequestState().cookies);

    actAsAnonymous(); // a second browser
    expect(expectOk(await openShareLink({ token }))).toEqual({ ok: false, message: "This link is no longer available." });

    actAsAnonymous();
    getRequestState().cookies = opener; // the first browser again
    expect(expectOk(await openShareLink({ token }))).toEqual({ ok: true });
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).viewCount).toBe(1);
  });

  it("rate-limits a client to 10 opens per link per 5 minutes", async () => {
    const { token } = await fileLink({ password: "rate" });
    actAsAnonymous();
    fromIp("198.51.100.30");
    for (let i = 0; i < 10; i++) expect(expectOk(await openShareLink({ token, password: "nope" })).message).toBe("Incorrect password.");
    expect(expectOk(await openShareLink({ token, password: "rate" }))).toEqual({
      ok: false,
      message: "Too many attempts. Try again in a few minutes.",
    });
    fromIp("198.51.100.31");
    expect(expectOk(await openShareLink({ token, password: "rate" }))).toEqual({ ok: true });
  });

  it("throttles a link after 30 wrong passwords from rotating clients", async () => {
    const { token } = await fileLink({ password: "rotate" });
    actAsAnonymous();
    for (let i = 0; i < 30; i++) {
      fromIp(`192.0.2.${i + 1}`);
      expect(expectOk(await openShareLink({ token, password: "bad" })).message).toBe("Incorrect password.");
    }
    fromIp("192.0.2.200");
    expect(expectOk(await openShareLink({ token, password: "rotate" }))).toEqual({
      ok: false,
      message: "Too many attempts. Try again in a few minutes.",
    });
  });

  it("refuses expired links", async () => {
    const { item, token } = await fileLink({ password: "late", expiresAt: isoIn(HOUR) });
    await db.shareLink.update({ where: { id: item.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    actAsAnonymous();
    expect(expectOk(await openShareLink({ token, password: "late" }))).toEqual({ ok: false, message: "This link is no longer available." });
  });
});

// Keep the ShareLinkItem type referenced for readers of the return shape.
export type { ShareLinkItem };
