import { describe, expect, it } from "vitest";
import { cn } from "@/lib/utils";

describe("lib/utils cn", () => {
  it.each([
    [["a", "b"], "a b"],
    [["a", false, null, undefined, 0, "", "b"], "a b"],
    [[{ a: true, b: false, c: 1 }], "a c"],
    [[["a", ["b", { c: true }]]], "a b c"],
    [["p-2", "p-4"], "p-4"],
    [["px-2 py-1", "p-3"], "p-3"],
    [["text-red-500", "text-blue-500"], "text-blue-500"],
    [["bg-red-500 hover:bg-red-600", "hover:bg-blue-600"], "bg-red-500 hover:bg-blue-600"],
    [[], ""],
  ] as const)("cn(%j) → %j", (inputs, expected) => {
    expect(cn(...(inputs as unknown as Parameters<typeof cn>))).toBe(expected);
  });
});
