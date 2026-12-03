import { afterEach, describe, expect, it, vi } from "vitest";
import { formatBytes, formatDate, formatRelativeDate } from "@/lib/format";

describe("lib/format", () => {
  describe("formatBytes", () => {
    it.each([
      ["0", "0 B"],
      ["1", "1 B"],
      ["1023", "1023 B"],
      ["1024", "1 KB"],
      ["1536", "1.5 KB"],
      ["1075", "1 KB"], // 1.0498 rounds to one decimal and drops the trailing zero
      ["1126", "1.1 KB"],
      [String(1024 ** 2), "1 MB"],
      [String(1024 ** 2 * 2.25), "2.3 MB"],
      [String(1024 ** 3), "1 GB"],
      [String(1024 ** 4), "1 TB"],
      [String(1024 ** 4 * 999), "999 TB"],
    ])("formats %s bytes as %s", (input, expected) => {
      expect(formatBytes(input)).toBe(expected);
    });

    it("accepts BigInt-serialized sizes beyond Number.MAX_SAFE_INTEGER precision", () => {
      expect(formatBytes("9007199254740993")).toBe(formatBytes(String(2 ** 53)));
    });

    // Sizes come from BigInt.toString() of real rows, so non-numeric or
    // negative input never reaches it in practice; documented as-is.
    it.each([["not-a-number"], ["-5"]])("produces NaN output for invalid input %s", (input) => {
      expect(formatBytes(input)).toMatch(/^NaN /);
    });

    it("has no unit beyond TB (petabyte sizes render an undefined unit)", () => {
      expect(formatBytes(String(1024 ** 5))).toBe("1 undefined");
    });
  });

  describe("formatDate", () => {
    it.each([
      ["2024-03-15T12:00:00.000Z", "Mar 15, 2024"],
      ["2000-01-01T12:00:00.000Z", "Jan 1, 2000"],
      ["2026-12-31T12:00:00.000Z", "Dec 31, 2026"],
    ])("formats %s as %s", (iso, expected) => {
      expect(formatDate(iso)).toBe(expected);
    });

    it("throws a RangeError for an unparseable date", () => {
      expect(() => formatDate("not a date")).toThrow(RangeError);
    });
  });

  describe("formatRelativeDate", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      [-10 * 1000, "less than a minute ago"],
      [-45 * 1000, "1 minute ago"],
      [-5 * 60 * 1000, "5 minutes ago"],
      [-3 * 60 * 60 * 1000, "about 3 hours ago"],
      [-2 * 24 * 60 * 60 * 1000, "2 days ago"],
      [2 * 24 * 60 * 60 * 1000, "in 2 days"],
    ])("renders an offset of %i ms as %s", (offset, expected) => {
      vi.useFakeTimers();
      const now = new Date("2026-06-15T12:00:00.000Z");
      vi.setSystemTime(now);
      expect(formatRelativeDate(new Date(now.getTime() + offset).toISOString())).toBe(expected);
    });
  });
});
