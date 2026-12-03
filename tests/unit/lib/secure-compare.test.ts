import { describe, expect, it } from "vitest";
import { hasBearerSecret, safeEqual } from "@/lib/secure-compare";

describe("lib/secure-compare", () => {
  describe("safeEqual", () => {
    it.each([
      ["", ""],
      ["secret", "secret"],
      ["日本語🔑", "日本語🔑"],
      ["x".repeat(10_000), "x".repeat(10_000)],
    ])("returns true for equal strings (%#)", (a, b) => {
      expect(safeEqual(a, b)).toBe(true);
    });

    it.each([
      ["secret", "Secret"],
      ["secret", "secret "],
      ["secret", ""],
      ["", "secret"],
      ["short", "a much longer value"],
      ["é", "é"], // visually equal, different code points
      ["x".repeat(10_000), "x".repeat(9_999) + "y"],
    ])("returns false for %j vs %j", (a, b) => {
      expect(safeEqual(a, b)).toBe(false);
    });
  });

  describe("hasBearerSecret", () => {
    const req = (authorization?: string) =>
      new Request("http://localhost/api/cron", {
        headers: authorization === undefined ? {} : { authorization },
      });

    it("accepts the exact bearer secret", () => {
      expect(hasBearerSecret(req("Bearer s3cret-value"), "s3cret-value")).toBe(true);
    });

    it.each([
      ["missing header", undefined],
      ["empty header", ""],
      ["wrong secret", "Bearer other"],
      ["no scheme", "s3cret-value"],
      ["lowercase scheme", "bearer s3cret-value"],
      ["basic scheme", "Basic s3cret-value"],
      ["extra whitespace", "Bearer  s3cret-value"],
      ["trailing data", "Bearer s3cret-value x"],
    ])("rejects %s", (_label, header) => {
      expect(hasBearerSecret(req(header), "s3cret-value")).toBe(false);
    });

    it("an empty configured secret only matches a literal 'Bearer ' header", () => {
      // Headers trims surrounding whitespace, so "Bearer " arrives as "Bearer".
      expect(hasBearerSecret(req("Bearer "), "")).toBe(false);
      expect(hasBearerSecret(req(), "")).toBe(false);
    });
  });
});
