import { describe, expect, it } from "vitest";
import { agrees, coverage, subjectBox, toAlpha, toPixels } from "@/lib/image-tools/mask";

/** A 10×10 mask whose subject fills columns 2–4 and rows 5–8. */
const SIDE = 10;
const alpha = new Uint8ClampedArray(SIDE * SIDE);
for (let y = 5; y <= 8; y++) for (let x = 2; x <= 4; x++) alpha[y * SIDE + x] = 255;

describe("lib/image-tools/mask", () => {
  it("turns logits into opacity, drops haze and hardens edges at low softness", () => {
    const logits = Float32Array.from([-20, -4, 0, 1, 20]);
    const natural = toAlpha(logits, 50);
    expect([natural[0], natural[1], natural[4]]).toEqual([0, 0, 255]);
    expect(natural[2]).toBeCloseTo(128, -1);
    expect(toAlpha(logits, 0)[3]).toBeGreaterThan(natural[3]);
    expect(toAlpha(logits, 100)[3]).toBeLessThan(natural[3]);
  });

  it("finds the subject's bounds and keeps the margin inside the image", () => {
    expect(subjectBox(alpha, SIDE, 128, 0)).toEqual({ left: 0.2, top: 0.5, right: 0.5, bottom: 0.9 });
    expect(subjectBox(alpha, SIDE, 128, 0.5)).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
    expect(subjectBox(new Uint8ClampedArray(SIDE * SIDE), SIDE, 128, 0)).toBeNull();
  });

  it("keeps pixel regions inside the image", () => {
    expect(toPixels({ left: 0, top: 0, right: 1, bottom: 1 }, 333, 77)).toEqual({ x: 0, y: 0, width: 333, height: 77 });
    expect(toPixels({ left: 0.99, top: 0.99, right: 1, bottom: 1 }, 1, 1)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });

  it("rejects a second pass that lost the subject", () => {
    const box = subjectBox(alpha, SIDE, 128, 0)!;
    expect(coverage(alpha)).toBeCloseTo(0.12);
    expect(agrees(alpha, new Uint8ClampedArray(SIDE * SIDE).fill(255), box)).toBe(true);
    expect(agrees(alpha, new Uint8ClampedArray(SIDE * SIDE), box)).toBe(false);
  });
});
