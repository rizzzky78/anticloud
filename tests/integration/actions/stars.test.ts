import { describe, expect, it } from "vitest";
import { isStarred, setStarred } from "@/actions/stars";
import { db } from "@/lib/db";
import { actAs, actAsAnonymous, createUser, expectErr, expectOk, uploadFile } from "../../helpers";

describe("actions/stars", () => {
  it("rejects anonymous callers", async () => {
    actAsAnonymous();
    expectErr(await setStarred({ fileId: "x", starred: true }), "UNAUTHORIZED");
    expectErr(await isStarred({ fileId: "x" }), "UNAUTHORIZED");
  });

  it("validates the payload", async () => {
    const user = await createUser();
    actAs(user);
    expectErr(await setStarred({ fileId: "", starred: true }), "BAD_REQUEST");
    expectErr(await setStarred({ fileId: "abc" }), "BAD_REQUEST");
  });

  it("stars and unstars an own file idempotently", async () => {
    const owner = await createUser();
    actAs(owner);
    const file = await uploadFile({ name: "star-me.txt" });

    expect(expectOk(await isStarred({ fileId: file.id }))).toBe(false);
    expectOk(await setStarred({ fileId: file.id, starred: true }));
    expectOk(await setStarred({ fileId: file.id, starred: true }));
    expect(expectOk(await isStarred({ fileId: file.id }))).toBe(true);
    expect(await db.fileStar.count({ where: { userId: owner.id, fileId: file.id } })).toBe(1);

    expectOk(await setStarred({ fileId: file.id, starred: false }));
    expect(expectOk(await isStarred({ fileId: file.id }))).toBe(false);
  });

  it("refuses to star a private file the caller cannot read", async () => {
    const owner = await createUser();
    const stranger = await createUser();
    actAs(owner);
    const file = await uploadFile({ name: "private.txt", visibility: "PRIVATE" });

    actAs(stranger);
    const err = await setStarred({ fileId: file.id, starred: true });
    expect(err.ok).toBe(false);
    expect(await db.fileStar.count({ where: { userId: stranger.id } })).toBe(0);
  });
});
