import { useSyncExternalStore } from "react";

const subscribeToNothing = () => () => {};

/**
 * A value only the browser knows. The server render and the hydration render use
 * `serverValue`, so the markup matches; the browser's value follows right after. `read` must
 * return the same value (by identity) while nothing changed.
 */
export function useClientValue<T>(read: () => T, serverValue: T): T {
  return useSyncExternalStore(subscribeToNothing, read, () => serverValue);
}

/** False on the server and while hydrating, true afterwards. */
export function useMounted(): boolean {
  return useClientValue(() => true, false);
}
