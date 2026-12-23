"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface PageResult<T> {
  items: T[];
  nextCursor: string | null;
}

export type LoadStatus = "idle" | "loading" | "error";

/** One row per id, in first-seen order: pages can overlap when rows move between loads. */
export function uniqueById<T extends { id: string }>(rows: T[]): T[] {
  return [...new Map(rows.map((row) => [row.id, row])).values()];
}

/** Parser for the usual `{ [key]: rows, nextCursor }` response. */
export function pageOf<T>(key: string) {
  return (json: unknown): PageResult<T> => {
    const data = (json ?? {}) as Record<string, unknown>;
    return {
      items: (data[key] as T[] | undefined) ?? [],
      nextCursor: (data.nextCursor as string | null | undefined) ?? null,
    };
  };
}

/** Stable identity, so an empty list does not look changed on every render. */
const NO_ITEMS: never[] = [];

interface InfiniteListOptions<T> {
  /** Endpoint for further pages; `cursor=` is appended. Null disables paging. */
  url: string | null;
  /** `nextCursor` of the server-rendered first page. */
  initialCursor: string | null;
  /**
   * Identity of the server-rendered first page. When it changes (e.g. after
   * `router.refresh()`), the pages loaded so far are re-fetched in the
   * background and swapped in, so stale rows never outlive a mutation.
   */
  resetToken: unknown;
  /** Map a JSON response to items + cursor. */
  parse: (json: unknown) => PageResult<T>;
}

interface State<T> {
  /** The endpoint these rows came from. */
  url: string | null;
  items: T[];
  cursor: string | null;
  status: LoadStatus;
  error: string | null;
}

async function fetchPage<T>(
  url: string,
  cursor: string,
  signal: AbortSignal,
  parse: (json: unknown) => PageResult<T>,
): Promise<PageResult<T>> {
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}cursor=${encodeURIComponent(cursor)}`, {
    signal,
    cache: "no-store",
    headers: { accept: "application/json" },
  });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (json as { message?: unknown } | null)?.message;
    throw new Error(typeof message === "string" && message ? message : "Failed to load more files");
  }
  return parse(json);
}

/**
 * Cursor-paged list that continues a server-rendered first page. Returns only
 * the rows loaded after it; callers render `[...firstPage, ...items]` and
 * de-duplicate with `uniqueById`.
 * In-flight requests are aborted on unmount and on reset. When the query itself
 * (folder, sort, filters) changes, either remount the consumer (React `key`) or
 * change `url` together with `resetToken`: rows of another url are dropped at once.
 */
export function useInfiniteList<T>({ url, initialCursor, resetToken, parse }: InfiniteListOptions<T>) {
  const fresh: State<T> = { url, items: NO_ITEMS, cursor: initialCursor, status: "idle", error: null };
  const [stored, setState] = useState<State<T>>(fresh);
  const state = stored.url === url ? stored : fresh;
  const abortRef = useRef<AbortController | null>(null);
  const busyRef = useRef(false);
  const latest = useRef({ url, initialCursor, parse, state });
  useEffect(() => {
    latest.current = { url, initialCursor, parse, state };
  });

  const loadMore = useCallback(async () => {
    const { url, parse, state } = latest.current;
    if (!url || !state.cursor || busyRef.current) return;
    busyRef.current = true;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setState({ ...state, status: "loading", error: null });
    try {
      const page = await fetchPage(url, state.cursor, ctrl.signal, parse);
      if (ctrl.signal.aborted) return;
      setState({
        url,
        items: [...state.items, ...page.items],
        cursor: page.nextCursor,
        status: "idle",
        error: null,
      });
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setState({
        ...state,
        status: "error",
        error: err instanceof Error ? err.message : "Failed to load more files",
      });
    } finally {
      if (abortRef.current === ctrl) {
        abortRef.current = null;
        busyRef.current = false;
      }
    }
  }, []);

  // The first page changed under us: re-fetch as many rows as were loaded,
  // keeping the old ones on screen until the fresh ones arrive.
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    abortRef.current?.abort();
    const { url, initialCursor, parse, state } = latest.current;
    const target = state.items.length;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    busyRef.current = true;
    const finish = (next: State<T>) => {
      if (ctrl.signal.aborted) return;
      abortRef.current = null;
      busyRef.current = false;
      setState(next);
    };
    void (async () => {
      const items: T[] = [];
      let cursor = initialCursor;
      try {
        while (url && cursor && items.length < target) {
          const page = await fetchPage(url, cursor, ctrl.signal, parse);
          items.push(...page.items);
          cursor = page.nextCursor;
        }
        finish({ url, items, cursor, status: "idle", error: null });
      } catch {
        // Fall back to the fresh first page; scrolling loads the rest again.
        finish({ url, items: [], cursor: initialCursor, status: "idle", error: null });
      }
    })();
    return () => ctrl.abort();
  }, [resetToken]);

  useEffect(() => () => abortRef.current?.abort(), []);

  return {
    items: state.items,
    hasMore: !!url && state.cursor !== null,
    status: state.status,
    error: state.error,
    loadMore,
  };
}
