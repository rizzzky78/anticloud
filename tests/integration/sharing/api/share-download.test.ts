import { beforeAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/s/[token]/route";
import { createShareLink, openShareLink, revokeShareLink } from "@/actions/share-links";
import { db } from "@/lib/db";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { auditRows, bodyBytes, tokenOf } from "../../../helpers/sharing-helpers";

let owner: TestUser;

beforeAll(async () => {
  owner = await createUser();
});

async function link(controls: Record<string, unknown> = {}, content = "share me please") {
  actAs(owner);
  const file = await uploadFile({ name: "doc.txt", content });
  const item = expectOk(await createShareLink({ kind: "FILE", fileId: file.id, ...controls }));
  actAsAnonymous();
  return { file, item, token: tokenOf(item) };
}

const get = (token: string, query = "") => callRoute(GET, { path: `/api/s/${token}${query}`, params: { token } });

describe("GET /api/s/[token]", () => {
  it("streams the file anonymously as a download, counts it and audits it", async () => {
    const { item, token, file } = await link({}, "exact bytes");
    const res = await get(token);
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString()).toBe("exact bytes");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).downloadCount).toBe(1);
    expect(await auditRows("share_link.download", file.id)).toHaveLength(1);
    expect(await db.shareLinkAccess.count({ where: { linkId: item.id, event: "DOWNLOAD" } })).toBe(1);
  });

  it("serves an uncounted inline preview for previewable types only", async () => {
    const { item, token } = await link();
    const res = await get(token, "?preview=1");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition") ?? "").not.toMatch(/^attachment/);
    await res.arrayBuffer();
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).downloadCount).toBe(0);

    actAs(owner);
    const zip = await uploadFile({ name: "a.bin", mimeType: "application/octet-stream" });
    const zipLink = expectOk(await createShareLink({ kind: "FILE", fileId: zip.id }));
    actAsAnonymous();
    expect((await get(tokenOf(zipLink), "?preview=1")).status).toBe(415);
  });

  it("answers 404 for unknown tokens and 410 for revoked, expired or exhausted links", async () => {
    expect((await get("nope")).status).toBe(404);

    const revoked = await link();
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: revoked.item.id }));
    expect((await get(revoked.token)).status).toBe(410);

    const expired = await link();
    await db.shareLink.update({ where: { id: expired.item.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect((await get(expired.token)).status).toBe(410);

    const capped = await link({ maxDownloads: 1 });
    expect((await get(capped.token)).status).toBe(200);
    expect((await get(capped.token)).status).toBe(410);

    const deleted = await link();
    await db.file.update({ where: { id: deleted.file.id }, data: { deletedAt: new Date() } });
    expect((await get(deleted.token)).status).toBe(404);
  });

  it("refuses downloads on view-only links but allows previews", async () => {
    const { token } = await link({ allowDownload: false });
    expect((await get(token)).status).toBe(403);
    expect((await get(token, "?preview=1")).status).toBe(200);
  });

  it("requires the grant cookie for password links", async () => {
    const { token } = await link({ password: "letmein" });
    expect((await get(token)).status).toBe(401);
    expect(expectOk(await openShareLink({ token, password: "letmein" }))).toEqual({ ok: true });
    expect((await get(token)).status).toBe(200);
    actAsAnonymous();
    expect((await get(token)).status).toBe(401);
  });
});
