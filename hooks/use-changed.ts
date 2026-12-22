import { useState } from "react";

/**
 * True during the render in which any of `values` differs from the previous render, and false
 * on the first one. For state that must follow a prop: React applies a state update made while
 * rendering before it paints, so nothing stale is shown, unlike a reset in an effect.
 *
 * @example if (useChanged(isOpen) && isOpen) setName(currentName);
 */
export function useChanged(...values: unknown[]): boolean {
  const [previous, setPrevious] = useState(values);
  if (values.every((value, i) => Object.is(value, previous[i]))) return false;
  setPrevious(values);
  return true;
}
