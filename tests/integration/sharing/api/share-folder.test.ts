import { beforeAll, describe, expect, it } from "vitest";
import { GET as getFile } from "@/app/api/s/[token]/route";
import { GET as getZip } from "@/app/api/s/[token]/zip/route";
import { createShareLink, openShareLink, revokeShareLink } from "@/actions/share-links";
import { createFolder } from "@/actions/folders";
import { setFilePassword } from "@/actions/file-config";
import { db } from "@/lib/db";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { auditRows, bodyBytes, fromIp, tokenOf } from "../../../helpers/sharing-helpers";

let owner: TestUser;
let n = 0;

beforeAll(async () => {
  owner = await createUser();
});

/** A folder with a nested layout plus files a folder link must never expose. */
async function sharedFolder(controls: Record<string, unknown> = {}) {
  const name = `shared-${++n}`;
  const root = `/${name}`;
  actAs(owner);
  expectOk(await createFolder({ parentPath: "/", name }));
  const top = await uploadFile({ name: "top.txt", content: "top file", folderPath: root });
  const deep = await uploadFile({ name: "deep.txt", content: "deep file", folderPath: `${root}/sub/inner` });
  const locked = await uploadFile({ name: "locked.txt", content: "secret", folderPath: root });
  expectOk(await setFilePassword({ fileId: locked.id, password: "1234" }));
  const outside = await uploadFile({ name: "outside.txt", folderPath: `${root}-sibling` });
  const item = expectOk(await createShareLink({ kind: "FOLDER", folderPath: root, ...controls }));
  actAsAnonymous();
  return { item, token: tokenOf(item), root, top, deep, locked, outside };
}

const file = (token: string, fileId: string, extra = "") =>
  callRoute(getFile, { path: `/api/s/${token}?file=${fileId}${extra}`, params: { token } });
const zip = (token: string, dir?: string) =>
  callRoute(getZip, { path: `/api/s/${token}/zip${dir !== undefined ? `?dir=${encodeURIComponent(dir)}` : ""}`, params: { token } });

/** File names in a ZIP's central directory (stored/deflated alike). */
function zipEntries(buf: Buffer): string[] {
  const names: string[] = [];
  for (let i = 0; i + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(i) !== 0x02014b50) continue;
    const nameLen = buf.readUInt16LE(i + 28);
    names.push(buf.subarray(i + 46, i + 46 + nameLen).toString("utf8"));
  }
  return names.sort();
}

describe("GET /api/s/[token]?file= (folder links)", () => {
  it("serves files anywhere in the shared subtree and counts downloads", async () => {
    const { item, token, top, deep } = await sharedFolder();
    const res = await file(token, deep.id);
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString()).toBe("deep file");
    expect((await bodyBytes(await file(token, top.id))).toString()).toBe("top file");
    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).downloadCount).toBe(2);
    const details = (await db.shareLinkAccess.findMany({ where: { linkId: item.id } })).map((a) => a.detail).sort();
    expect(details).toEqual(["deep.txt", "top.txt"]);
  });

  it("never serves password-protected, outside or missing files, or a folder link without ?file", async () => {
    const { token, locked, outside } = await sharedFolder();
    expect((await file(token, locked.id)).status).toBe(404);
    expect((await file(token, outside.id)).status).toBe(404);
    expect((await file(token, "missing")).status).toBe(404);
    expect((await file(token, "x".repeat(65))).status).toBe(404);
    expect((await callRoute(getFile, { path: `/api/s/${token}`, params: { token } })).status).toBe(404);
  });

  it("allows previews but refuses downloads on view-only folder links", async () => {
    const { token, top } = await sharedFolder({ allowDownload: false });
    expect((await file(token, top.id)).status).toBe(403);
    expect((await file(token, top.id, "&preview=1")).status).toBe(200);
  });
});

describe("GET /api/s/[token]/zip", () => {
  it("zips the shared folder with its layout, minus locked files, as one download", async () => {
    const { item, token, root } = await sharedFolder();
    const res = await zip(token);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    const name = root.slice(1);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${name}.zip"; filename*=UTF-8''${name}.zip`);
    const entries = zipEntries(await bodyBytes(res));
    expect(entries.some((e) => e.endsWith("top.txt"))).toBe(true);
    expect(entries.some((e) => e.endsWith("sub/inner/deep.txt"))).toBe(true);
    expect(entries.some((e) => e.includes("locked"))).toBe(false);
    expect(entries.some((e) => e.includes("outside"))).toBe(false);

    expect((await db.shareLink.findUniqueOrThrow({ where: { id: item.id } })).downloadCount).toBe(1);
    const [audit] = await auditRows("share_link.download_zip", root);
    expect(audit.metadata).toMatchObject({ linkId: item.id, files: 2 });
  });

  it("zips a subfolder via ?dir and refuses paths that escape the share", async () => {
    const { token } = await sharedFolder();
    const res = await zip(token, "sub");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain('filename="sub.zip"');
    expect(zipEntries(await bodyBytes(res)).some((e) => e.endsWith("inner/deep.txt"))).toBe(true);
    expect((await zip(token, "../")).status).toBe(404);
    expect((await zip(token, "nothing-here")).status).toBe(404);
  });

  it("refuses file links, view-only links, revoked links and exhausted caps", async () => {
    actAs(owner);
    const f = await uploadFile();
    const fileLink = expectOk(await createShareLink({ kind: "FILE", fileId: f.id }));
    actAsAnonymous();
    expect((await zip(tokenOf(fileLink))).status).toBe(404);
    expect((await zip("unknown")).status).toBe(404);

    const viewOnly = await sharedFolder({ allowDownload: false });
    expect((await zip(viewOnly.token)).status).toBe(403);

    const revoked = await sharedFolder();
    actAs(owner);
    expectOk(await revokeShareLink({ linkId: revoked.item.id }));
    actAsAnonymous();
    expect((await zip(revoked.token)).status).toBe(410);

    const capped = await sharedFolder({ maxDownloads: 1 });
    expect((await zip(capped.token)).status).toBe(200);
    expect((await zip(capped.token)).status).toBe(410);
  });

  it("requires the grant cookie on gated links", async () => {
    const { token } = await sharedFolder({ password: "zipit" });
    expect((await zip(token)).status).toBe(401);
    expectOk(await openShareLink({ token, password: "zipit" }));
    expect((await zip(token)).status).toBe(200);
  });

  it("rate-limits a client to 5 ZIPs per 10 minutes", async () => {
    const { token } = await sharedFolder();
    fromIp("198.51.100.50");
    for (let i = 0; i < 5; i++) {
      const res = await zip(token);
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    const limited = await zip(token);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("600");
  });
});
