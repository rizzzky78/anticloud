import { beforeAll, describe, expect, it } from "vitest";
import { POST } from "@/app/api/s/[token]/upload/route";
import { createShareLink, openShareLink, revokeShareLink } from "@/actions/share-links";
import { createFolder, shareFolder } from "@/actions/folders";
import { db } from "@/lib/db";
import { storage, BUCKET } from "@/lib/storage";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, readJson, type TestUser } from "../../../helpers";
import { auditRows, fromIp, notificationsOf, tokenOf } from "../../../helpers/sharing-helpers";

let owner: TestUser;
let n = 0;

beforeAll(async () => {
  owner = await createUser({ name: "Drop Owner" });
});

async function request(controls: Record<string, unknown> = {}, by: TestUser = owner) {
  const name = `drop-${++n}`;
  actAs(owner);
  expectOk(await createFolder({ parentPath: "/", name }));
  if (by !== owner) expectOk(await shareFolder({ path: `/${name}`, targetType: "user", targetId: by.id, role: "EDITOR" }));
  actAs(by);
  const item = expectOk(await createShareLink({ kind: "REQUEST", folderPath: `/${name}`, ...controls }));
  actAsAnonymous();
  return { item, token: tokenOf(item), path: `/${name}` };
}

function upload(
  token: string,
  opts: { name?: string; content?: string | Buffer; type?: string; uploader?: string; headers?: Record<string, string> } = {},
) {
  const bytes = Buffer.isBuffer(opts.content) ? opts.content : Buffer.from(opts.content ?? "dropped content");
  return callRoute(POST, {
    method: "POST",
    path: `/api/s/${token}/upload`,
    params: { token },
    body: bytes,
    headers: {
      "content-type": opts.type ?? "text/plain",
      "content-length": String(bytes.byteLength),
      "x-display-name": encodeURIComponent(opts.name ?? "report.txt"),
      ...(opts.uploader ? { "x-uploader-name": encodeURIComponent(opts.uploader) } : {}),
      ...opts.headers,
    },
  });
}

async function errorOf(res: Response) {
  return { status: res.status, ...(await readJson<{ code: string; message: string }>(res)) };
}

// Smallest valid PNG signature header plus padding.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

describe("POST /api/s/[token]/upload", () => {
  it("stores an anonymous upload as a private file of the link creator, with side effects", async () => {
    const { item, token, path } = await request({ label: "Invoices" });
    const res = await upload(token, { name: "invoice.txt", content: "line items", uploader: "Jo\u0007 Client" });
    expect(res.status).toBe(201);
    expect(await readJson(res)).toEqual({ ok: true, name: "invoice.txt" });

    const file = await db.file.findFirstOrThrow({ where: { folderPath: path } });
    expect(file).toMatchObject({ ownerId: owner.id, displayName: "invoice.txt", visibility: "PRIVATE", mimeType: "text/plain" });
    expect(file.size).toBe(BigInt(10));
    const stat = await storage.statObject(BUCKET, file.objectKey);
    expect(stat.size).toBe(10);

    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).uploadCount).toBe(1);
    const [access] = await db.shareLinkAccess.findMany({ where: { linkId: item.id, event: "UPLOAD" } });
    expect(access.detail).toBe("invoice.txt (from Jo Client)");
    const [audit] = await auditRows("share_link.upload", file.id);
    expect(audit).toMatchObject({ actorId: null, metadata: { linkId: item.id, displayName: "invoice.txt", folderPath: path, uploader: "Jo Client" } });
    const notes = await notificationsOf(owner.id);
    expect(notes.some((m) => m.message.includes('"invoice.txt (from Jo Client)" was uploaded'))).toBe(true);
  });

  it("answers 404 for unknown tokens and non-request links, 400 for revoked or expired links", async () => {
    expect(await errorOf(await upload("nope"))).toMatchObject({ status: 404, code: "NOT_FOUND" });

    const { path } = await request();
    actAs(owner);
    const folderLink = expectOk(await createShareLink({ kind: "FOLDER", folderPath: path }));
    actAsAnonymous();
    expect(await errorOf(await upload(tokenOf(folderLink)))).toMatchObject({ status: 404, message: "Not an upload link" });

    const revoked = await request();
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: revoked.item.id }));
    actAsAnonymous();
    expect(await errorOf(await upload(revoked.token))).toMatchObject({
      status: 400,
      message: "This upload link is no longer accepting files",
    });

    const expired = await request();
    await db.shareLink.update({ where: { id: expired.item.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect((await upload(expired.token)).status).toBe(400);
  });

  it("requires opening password-protected requests first", async () => {
    const { token } = await request({ password: "drop1" });
    expect(await errorOf(await upload(token))).toMatchObject({ status: 401, message: "Open the link before uploading" });
    expect(expectOk(await openShareLink({ token, password: "drop1" }))).toEqual({ ok: true });
    expect((await upload(token)).status).toBe(201);
  });

  it("enforces the upload cap and releases the slot when an upload fails", async () => {
    const { item, token } = await request({ maxUploads: 2, allowedExtensions: ["txt"] });
    expect((await upload(token, { name: "a.txt" })).status).toBe(201);
    expect((await upload(token, { name: "bad.exe" })).status).toBe(400);
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).uploadCount).toBe(1);
    expect((await upload(token, { name: "b.txt" })).status).toBe(201);
    // Exhausted now.
    expect(await errorOf(await upload(token, { name: "c.txt" }))).toMatchObject({ status: 400 });
    expect(await db.file.count({ where: { folderPath: item.folderPath! } })).toBe(2);
  });

  it("validates size, name, extension and declared type against the bytes", async () => {
    const { token } = await request({ maxUploadMb: 1, allowedExtensions: ["png", "txt"] });
    expect(await errorOf(await upload(token, { content: Buffer.alloc(1024 * 1024 + 1, 97), name: "big.txt" }))).toMatchObject({
      status: 400,
      message: "The file is larger than this link allows",
    });
    expect(await errorOf(await upload(token, { name: "notes.pdf" }))).toMatchObject({
      status: 400,
      message: "Allowed file types: png, txt",
    });
    expect(await errorOf(await upload(token, { name: "" }))).toMatchObject({ status: 400, message: "Invalid file name or type" });
    expect(
      await errorOf(await upload(token, { content: "x", headers: { "content-length": "0" } })),
    ).toMatchObject({ status: 400, message: "The file is empty" });

    // An image extension must match the content.
    expect(await errorOf(await upload(token, { name: "fake.png", type: "image/png", content: "not a png at all" }))).toMatchObject({
      status: 400,
      message: "The file's content does not match its type",
    });
    const ok = await upload(token, { name: "real.png", type: "application/octet-stream", content: PNG });
    expect(ok.status).toBe(201);
    expect((await db.file.findFirstOrThrow({ where: { displayName: "real.png" } })).mimeType).toBe("image/png");
  });

  it("refuses incomplete bodies without leaving a file behind", async () => {
    const { item, token } = await request();
    const res = await upload(token, { content: "short", headers: { "content-length": "50" } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await db.file.count({ where: { folderPath: item.folderPath! } })).toBe(0);
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).uploadCount).toBe(0);
  });

  it("stops accepting files when the creator loses upload rights on the folder", async () => {
    const editor = await createUser();
    const { token } = await request({}, editor);
    expect((await upload(token)).status).toBe(201);
    await db.folderPermission.deleteMany({ where: { userId: editor.id } });
    expect(await errorOf(await upload(token))).toMatchObject({
      status: 400,
      message: "This upload link is no longer accepting files",
    });
  });

  it("stops accepting files when the creator account is gone", async () => {
    const editor = await createUser();
    const { token } = await request({}, editor);
    await db.user.delete({ where: { id: editor.id } });
    expect(await errorOf(await upload(token))).toMatchObject({ status: 400 });
  });

  it("rate-limits one client to 30 uploads per 10 minutes", async () => {
    const { token } = await request();
    fromIp("198.51.100.40");
    for (let i = 0; i < 30; i++) expect((await upload(token, { name: `f${i}.txt` })).status).toBe(201);
    expect(await errorOf(await upload(token, { name: "f31.txt" }))).toMatchObject({ status: 429, code: "RATE_LIMITED" });
    fromIp("198.51.100.41");
    expect((await upload(token, { name: "other.txt" })).status).toBe(201);
  });
});
