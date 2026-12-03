import { describe, expect, it } from "vitest";
import { NS, redisKey } from "@/lib/redis";

describe("lib/redis redisKey", () => {
  it.each([
    [NS.perm, ["u1", "f1"], "perm:u1:f1"],
    [NS.session, [], "session"],
    [NS.job, [42], "job:42"],
    [NS.tags, ["suggest", "0", "u", 10, ""], "tags:suggest:0:u:10:"],
    [NS.search, ["a:b"], "search:a:b"],
  ] as const)("redisKey(%s, %j) → %s", (ns, parts, expected) => {
    expect(redisKey(ns, ...parts)).toBe(expected);
  });

  it("defines every key namespace once", () => {
    expect(NS).toEqual({
      session: "session",
      perm: "perm",
      filemeta: "filemeta",
      search: "search",
      job: "job",
      ratelimit: "ratelimit",
      usage: "usage",
      folders: "folders",
      tags: "tags",
    });
    expect(new Set(Object.values(NS)).size).toBe(Object.keys(NS).length);
  });
});
