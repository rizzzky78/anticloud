/** Pure arithmetic on the model's output: a square grid of logits, one per mask pixel. */

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

const sigmoid = (value: number) => 1 / (1 + Math.exp(-value));

/**
 * Opacity 0–255 per mask pixel. `softness` 50 is the model's own edge; lower
 * is crisper, higher keeps more of the half-transparent fringe. Near-zero
 * opacity is dropped, so no faint haze stays in the background.
 */
export function toAlpha(logits: Float32Array, softness: number): Uint8ClampedArray {
  const gain = softness <= 50 ? 4 ** ((50 - softness) / 50) : 2 ** ((50 - softness) / 50);
  const alpha = new Uint8ClampedArray(logits.length);
  for (let i = 0; i < logits.length; i++) {
    const opacity = sigmoid(logits[i] * gain);
    alpha[i] = opacity < 0.03 ? 0 : opacity * 255;
  }
  return alpha;
}

/**
 * The subject's bounds as fractions of the image, with a margin; `null` when
 * nothing is at least `minAlpha` opaque.
 */
export function subjectBox(alpha: Uint8ClampedArray, side: number, minAlpha: number, margin: number): Box | null {
  let left = side;
  let top = side;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      if (alpha[y * side + x] < minAlpha) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  if (right < 0) return null;
  return {
    left: Math.max(0, left / side - margin),
    top: Math.max(0, top / side - margin),
    right: Math.min(1, (right + 1) / side + margin),
    bottom: Math.min(1, (bottom + 1) / side + margin),
  };
}

/** A fractional box in whole pixels, rounded outwards. */
export function toPixels(box: Box, width: number, height: number) {
  const x = Math.floor(box.left * width);
  const y = Math.floor(box.top * height);
  return {
    x,
    y,
    width: Math.max(1, Math.min(width, Math.ceil(box.right * width)) - x),
    height: Math.max(1, Math.min(height, Math.ceil(box.bottom * height)) - y),
  };
}

/** How much of the mask is subject, 0–1. */
export function coverage(alpha: Uint8ClampedArray): number {
  let sum = 0;
  for (const value of alpha) sum += value;
  return sum / (alpha.length * 255);
}

const area = (box: Box) => (box.right - box.left) * (box.bottom - box.top);

/**
 * Whether a second look at `box` can sharpen the edges: the subject must fill
 * little enough of the image for the crop to gain resolution.
 */
export const worthRefining = (box: Box) => area(box) < 0.7;

/** Reject a second pass that lost the subject once it was cut from its surroundings. */
export const agrees = (first: Uint8ClampedArray, second: Uint8ClampedArray, box: Box) =>
  coverage(second) * area(box) > coverage(first) * 0.6;
