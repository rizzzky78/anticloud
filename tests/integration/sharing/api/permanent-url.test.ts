import { beforeAll, describe, expect, it } from "vitest";
import { GET } from "@/app/api/files/p/[token]/route";
import { generatePermanentToken, revokePermanentToken, setFilePassword, setMentionRestricted, unlockFile } from "@/actions/file-config";
import { setVisibility } from "@/actions/files";
import { db } from "@/lib/db";
import { actAs, actAsAnonymous, callRoute, createUser, expectErr, expectOk, uploadFile, type TestUser } from "../../../helpers";
import { auditRows, bodyBytes } from "../../../helpers/sharing-helpers";

let owner: TestUser;
let stranger: TestUser;

beforeAll(async () => {
  [owner, stranger] = await Promise.all([createUser(), createUser()]);
});

async function permanent(visibility: "PUBLIC" | "PRIVATE" = "PUBLIC", content = "permanent bytes") {
  actAs(owner);
  const file = await uploadFile({ name: "perm.txt", visibility, content });
  const result = expectOk(await generatePermanentToken({ fileId: file.id }));
  actAsAnonymous();
  return { file, ...result };
}

const get = (token: string, query = "") => callRoute(GET, { path: `/api/files/p/${token}${query}`, params: { token } });

describe("generatePermanentToken / revokePermanentToken", () => {
  it("issues a URL-safe token on the request origin, for managers only", async () => {
    const { file, token, url } = await permanent();
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(url).toBe(`${process.env.APP_URL}/api/files/p/${token}`);
    expect((await db.file.findUniqueOrThrow({ where: { id: file.id } })).permanentUrlToken).toBe(token);
    expect(await auditRows("file.generate_token", file.id)).toHaveLength(1);

    actAs(stranger);
    expectErr(await generatePermanentToken({ fileId: file.id }), "FORBIDDEN");
    expectErr(await revokePermanentToken({ fileId: file.id }), "FORBIDDEN");
    actAsAnonymous();
    expectErr(await generatePermanentToken({ fileId: file.id }), "UNAUTHORIZED");
  });
});

describe("GET /api/files/p/[token]", () => {
  it("serves a public file anonymously, cacheably, and audits it", async () => {
    const { file, token } = await permanent("PUBLIC", "hello permanent");
    const res = await get(token);
    expect(res.status).toBe(200);
    expect((await bodyBytes(res)).toString()).toBe("hello permanent");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300, stale-while-revalidate=60");
    expect(res.headers.get("content-disposition") ?? "").not.toMatch(/^attachment/);
    expect(await auditRows("file.permanent_url_serve", file.id)).toHaveLength(1);

    const dl = await get(token, "?download=1");
    expect(dl.headers.get("content-disposition")).toMatch(/^attachment/);
    await dl.arrayBuffer();
  });

  it("answers 404 for junk, unknown, revoked and regenerated tokens", async () => {
    expect((await get("short")).status).toBe(404);
    expect((await get("has spaces in it!!!!!!")).status).toBe(404);
    expect((await get("a".repeat(32))).status).toBe(404);

    const { file, token } = await permanent();
    actAs(owner);
    const fresh = expectOk(await generatePermanentToken({ fileId: file.id }));
    actAsAnonymous();
    expect((await get(token)).status).toBe(404);
    expect((await get(fresh.token)).status).toBe(200);

    actAs(owner);
    expectOk(await revokePermanentToken({ fileId: file.id }));
    actAsAnonymous();
    expect((await get(fresh.token)).status).toBe(404);
    expect(await auditRows("file.revoke_token", file.id)).toHaveLength(1);
  });

  it("stops serving when the file becomes private, restricted, deleted or expired", async () => {
    const priv = await permanent("PRIVATE");
    expect((await get(priv.token)).status).toBe(404);

    const flipped = await permanent();
    actAs(owner);
    expectOk(await setVisibility({ fileId: flipped.file.id, visibility: "PRIVATE" }));
    actAsAnonymous();
    expect((await get(flipped.token)).status).toBe(404);
    actAs(owner);
    expectOk(await setVisibility({ fileId: flipped.file.id, visibility: "PUBLIC" }));
    actAsAnonymous();
    expect((await get(flipped.token)).status).toBe(200);

    const restricted = await permanent();
    actAs(owner);
    expectOk(await setMentionRestricted({ fileId: restricted.file.id, isMentionRestricted: true }));
    actAsAnonymous();
    expect((await get(restricted.token)).status).toBe(404);

    const deleted = await permanent();
    await db.file.update({ where: { id: deleted.file.id }, data: { deletedAt: new Date() } });
    expect((await get(deleted.token)).status).toBe(404);

    const expired = await permanent();
    await db.file.update({ where: { id: expired.file.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect((await get(expired.token)).status).toBe(404);
  });

  it("serves a password-protected file only to a browser that unlocked it, privately cached", async () => {
    const { file, token } = await permanent();
    actAs(owner);
    expectOk(await setFilePassword({ fileId: file.id, password: "pw99" }));
    // The owner's session does not bypass the gate on this anonymous URL.
    expect((await get(token)).status).toBe(404);

    actAsAnonymous();
    expect((await get(token)).status).toBe(404);
    expect(expectOk(await unlockFile({ fileId: file.id, password: "pw99" }))).toEqual({ ok: true });
    const res = await get(token);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    await res.arrayBuffer();
  });
});
