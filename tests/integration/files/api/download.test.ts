import { describe, expect, it } from "vitest";
import { GET as download } from "@/app/api/files/[id]/route";
import { GET as list } from "@/app/api/files/route";
import { unlockFile } from "@/actions/file-config";
import { db } from "@/lib/db";
import { invalidatePermCache } from "@/lib/permissions";
import { buildObjectKey, putObject, KeyPrefix } from "@/lib/storage";
import { actAs, actAsAnonymous, callRoute, createUser, expectOk, getRequestState, readJson, uploadFile } from "../../../helpers";
import { auditCount, grantFile, makePng, pdfBytes, readBytes } from "../../../helpers/files-core";

function get(id: string, query = "", headers?: Record<string, string>) {
  return callRoute(download, { path: `/api/files/${id}${query}`, params: { id }, headers });
}

describe("GET /api/files/[id]", () => {
  it("streams the owner's file with safe headers and audits the view", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "notes.txt", content: "hello world" });

    const res = await get(id);
    expect(res.status).toBe(200);
    expect((await readBytes(res)).toString()).toBe("hello world");
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("content-length")).toBe("11");
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="notes.txt"; filename*=UTF-8''notes.txt`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "file.download", targetId: id } });
    expect(audit).toMatchObject({ actorId: owner.id, metadata: { displayName: "notes.txt" } });
  });

  it("forces a download with ?download=1 and serves dangerous types as attachments", async () => {
    const owner = await createUser();
    actAs(owner);
    const html = await uploadFile({ name: "page.html", content: "<script>x</script>", mimeType: "text/html" });
    const svg = await uploadFile({ name: "logo.svg", content: "<svg/>", mimeType: "image/svg+xml" });
    const bin = await uploadFile({ name: "tool.exe", content: "MZ", mimeType: "application/x-msdownload" });
    const pdf = await uploadFile({ name: "doc.pdf", content: pdfBytes(), mimeType: "application/pdf" });

    const forced = await get(html.id, "?download=1");
    expect(forced.headers.get("content-type")).toBe("application/octet-stream");
    expect(forced.headers.get("content-disposition")).toMatch(/^attachment; filename="page.html"/);

    // text/html is text-like: rendered as plain text, never as HTML.
    expect((await get(html.id)).headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const svgRes = await get(svg.id);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRes.headers.get("content-disposition")).toMatch(/^attachment/);
    expect((await get(bin.id)).headers.get("content-disposition")).toMatch(/^attachment/);
    const pdfRes = await get(pdf.id);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    expect(pdfRes.headers.get("content-security-policy")).toBeNull();
  });

  it("encodes non-ASCII names in Content-Disposition", async () => {
    const owner = await createUser();
    actAs(owner);
    const { id } = await uploadFile({ name: "résumé \"final\".txt" });
    expect((await get(id)).headers.get("content-disposition")).toBe(
      `inline; filename="r_sum_ _final_.txt"; filename*=UTF-8''${encodeURIComponent("résumé \"final\".txt")}`,
    );
  });

  describe("ranges", () => {
    it("serves satisfiable single ranges as 206 and audits only the first", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ content: "0123456789" });

      const head = await get(id, "", { range: "bytes=0-3" });
      expect(head.status).toBe(206);
      expect((await readBytes(head)).toString()).toBe("0123");
      expect(head.headers.get("content-range")).toBe("bytes 0-3/10");
      expect(head.headers.get("content-length")).toBe("4");

      const mid = await get(id, "", { range: "bytes=4-" });
      expect((await readBytes(mid)).toString()).toBe("456789");
      expect(mid.headers.get("content-range")).toBe("bytes 4-9/10");

      const suffix = await get(id, "", { range: "bytes=-3" });
      expect((await readBytes(suffix)).toString()).toBe("789");

      const clamped = await get(id, "", { range: "bytes=8-100" });
      expect(clamped.headers.get("content-range")).toBe("bytes 8-9/10");
      expect((await readBytes(clamped)).toString()).toBe("89");

      // Only the byte-0 request was audited.
      expect(await auditCount("file.download", id)).toBe(1);
    });

    it("falls back to the full body for malformed, multi or unsatisfiable ranges", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ content: "abcdef" });
      for (const range of ["bytes=10-12", "bytes=4-2", "bytes=0-1,3-4", "items=0-1", "bytes=-", "bytes=-0"]) {
        const res = await get(id, "", { range });
        expect(res.status, range).toBe(200);
        expect((await readBytes(res)).toString()).toBe("abcdef");
      }
    });
  });

  describe("access", () => {
    it("returns 404 (not 403) to strangers and anonymous visitors of private files", async () => {
      const owner = await createUser();
      const stranger = await createUser();
      actAs(owner);
      const { id } = await uploadFile();
      actAs(stranger);
      const res = await get(id);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("");
      actAsAnonymous();
      expect((await get(id)).status).toBe(404);
      expect((await get("does-not-exist")).status).toBe(404);
    });

    it("serves public files to anyone and grants to grantees", async () => {
      const owner = await createUser();
      const grantee = await createUser();
      actAs(owner);
      const pub = await uploadFile({ visibility: "PUBLIC", content: "public" });
      const priv = await uploadFile({ content: "granted" });
      await grantFile(priv.id, grantee.id, "VIEWER");

      actAsAnonymous();
      expect((await readBytes(await get(pub.id))).toString()).toBe("public");
      const anonAudit = await db.auditLog.findFirstOrThrow({ where: { action: "file.download", targetId: pub.id } });
      expect(anonAudit.actorId).toBeNull();
      actAs(grantee);
      expect((await readBytes(await get(priv.id))).toString()).toBe("granted");
    });

    it("SUPERADMIN can read every file; global ADMIN cannot read others' private files", async () => {
      const owner = await createUser();
      const sa = await createUser({ role: "SUPERADMIN" });
      const admin = await createUser({ role: "ADMIN" });
      actAs(owner);
      const { id } = await uploadFile();
      actAs(sa);
      expect((await get(id)).status).toBe(200);
      actAs(admin);
      expect((await get(id)).status).toBe(404);
    });

    it("hides soft-deleted and expired files, even from the owner", async () => {
      const owner = await createUser();
      actAs(owner);
      const trashed = await uploadFile();
      const expired = await uploadFile();
      await db.file.update({ where: { id: trashed.id }, data: { deletedAt: new Date() } });
      await db.file.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect((await get(trashed.id)).status).toBe(404);
      expect((await get(expired.id)).status).toBe(404);
    });

    it("mention-restricted public files need a mention", async () => {
      const owner = await createUser();
      const reader = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC" });
      await db.file.update({ where: { id }, data: { isMentionRestricted: true } });
      await invalidatePermCache(null, id);
      actAs(reader);
      expect((await get(id)).status).toBe(404);
      await db.fileMention.create({ data: { fileId: id, mentionedUserId: reader.id } });
      await invalidatePermCache(null, id);
      expect((await get(id)).status).toBe(200);
      actAsAnonymous();
      expect((await get(id)).status).toBe(404);
    });

    it("password-protected files serve nothing until unlocked; managers bypass the lock", async () => {
      const owner = await createUser();
      const viewer = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ visibility: "PUBLIC", password: "open1", content: "secret" });
      expect((await get(id)).status).toBe(200);

      actAs(viewer);
      expect((await get(id)).status).toBe(404);
      expect((await get(id, "?preview=1")).status).toBe(404);
      expect(expectOk(await unlockFile({ fileId: id, password: "open1" }))).toEqual({ ok: true });
      expect((await readBytes(await get(id))).toString()).toBe("secret");

      // A forged cookie value does not unlock.
      actAsAnonymous();
      getRequestState().cookies.set(`ac_file_${id}`, "forged");
      expect((await get(id)).status).toBe(404);
    });
  });

  describe("previews", () => {
    it("serves the WebP thumbnail when one exists, cacheable and unaudited", async () => {
      const owner = await createUser();
      actAs(owner);
      const { id } = await uploadFile({ name: "pic.png", content: await makePng(64, 64), mimeType: "image/png" });
      const { key } = buildObjectKey({ prefix: KeyPrefix.thumbnail });
      await putObject(key, "webp-bytes");
      await db.file.update({ where: { id }, data: { thumbnailKey: key } });

      const res = await get(id, "?preview=1");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/webp");
      expect(res.headers.get("cache-control")).toBe("private, max-age=300, stale-while-revalidate=600");
      expect((await readBytes(res)).toString()).toBe("webp-bytes");
      expect(await auditCount("file.download", id)).toBe(0);
    });

    it("falls back to small originals, refuses large originals without a thumbnail", async () => {
      const owner = await createUser();
      actAs(owner);
      const png = await makePng(16, 16);
      const small = await uploadFile({ name: "small.png", content: png, mimeType: "image/png" });
      const res = await get(small.id, "?preview=1");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("cache-control")).toBe("private, max-age=300, stale-while-revalidate=600");
      expect(await readBytes(res)).toEqual(png);

      // Pretend the original is larger than 3 MiB (size column drives the check).
      await db.file.update({ where: { id: small.id }, data: { size: BigInt(3 * 1024 * 1024 + 1) } });
      expect((await get(small.id, "?preview=1")).status).toBe(404);

      // A dangling thumbnail key falls through to the size check too.
      await db.file.update({ where: { id: small.id }, data: { thumbnailKey: "thumbs/gone" } });
      expect((await get(small.id, "?preview=1")).status).toBe(404);
      expect(await auditCount("file.download", small.id)).toBe(0);
    });
  });
});

describe("GET /api/files", () => {
  it("lists only public files for anonymous callers and everything readable for users", async () => {
    const owner = await createUser();
    actAs(owner);
    const pub = await uploadFile({ name: "pub.txt", visibility: "PUBLIC", folderPath: "/f" });
    const priv = await uploadFile({ name: "priv.txt", folderPath: "/f" });

    actAsAnonymous();
    const anon = await readJson<{ buckets: { files: { id: string }[] }[] }>(
      await callRoute(list, { path: "/api/files?folderPath=/f" }),
    );
    expect(anon.buckets.flatMap((b) => b.files.map((f) => f.id))).toEqual([pub.id]);

    actAs(owner);
    const res = await callRoute(list, { path: "/api/files?folderPath=%2Ff&sort=name&pageSize=1" });
    expect(res.status).toBe(200);
    const page = await readJson<{ buckets: { files: { id: string }[] }[]; nextCursor: string | null; prevCursor: string | null }>(res);
    expect(page.buckets[0].files.map((f) => f.id)).toEqual([priv.id]);
    expect(page.prevCursor).toBeNull();
    const next = await readJson<{ buckets: { files: { id: string }[] }[] }>(
      await callRoute(list, { path: `/api/files?folderPath=/f&sort=name&pageSize=1&cursor=${page.nextCursor}` }),
    );
    expect(next.buckets[0].files.map((f) => f.id)).toEqual([pub.id]);
  });

  it("validates the query string", async () => {
    for (const q of ["pageSize=0", "pageSize=201", "pageSize=abc", "sort=owner", "dir=up", "folderPath=/a/../b", `cursor=${"x".repeat(2049)}`]) {
      const res = await callRoute(list, { path: `/api/files?${q}` });
      expect(res.status, q).toBe(400);
      expect((await readJson<{ code: string }>(res)).code).toBe("BAD_REQUEST");
    }
  });
});
