import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { useInfiniteList, type PageResult } from "@/hooks/use-infinite-list";
import { LoadMore } from "@/components/load-more";
import { deferred, setup } from "../helpers/components-render";

interface Row {
  id: string;
}
const parse = (json: unknown): PageResult<Row> => {
  const data = (json ?? {}) as { rows?: Row[]; next?: string | null };
  return { items: data.rows ?? [], nextCursor: data.next ?? null };
};
const page = (ids: string[], next: string | null) =>
  new Response(JSON.stringify({ rows: ids.map((id) => ({ id })), next }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

type Opts = Parameters<typeof useInfiniteList<Row>>[0];
function renderList(opts: Partial<Opts> = {}) {
  return renderHook((props: Opts) => useInfiniteList<Row>(props), {
    initialProps: { url: "/api/rows?view=all", initialCursor: "c1", resetToken: 1, parse, ...opts },
  });
}

describe("useInfiniteList", () => {
  it.each([
    ["a URL and a cursor", { url: "/api/rows", initialCursor: "c1" }, true],
    ["the last page (null cursor)", { url: "/api/rows", initialCursor: null }, false],
    ["paging disabled (null URL)", { url: null, initialCursor: "c1" }, false],
  ])("hasMore with %s", (_label, opts, expected) => {
    const { result } = renderList(opts);
    expect(result.current.hasMore).toBe(expected);
    expect(result.current.items).toEqual([]);
    expect(result.current.status).toBe("idle");
  });

  it("appends the next page, following the cursor until the last page", async () => {
    fetchMock.mockResolvedValueOnce(page(["a", "b"], "c2")).mockResolvedValueOnce(page(["c"], null));
    const { result } = renderList();

    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/rows?view=all&cursor=c1", {
      signal: expect.any(AbortSignal),
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    expect(result.current.items.map((r) => r.id)).toEqual(["a", "b"]);
    expect(result.current.hasMore).toBe(true);

    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/rows?view=all&cursor=c2", expect.anything());
    expect(result.current.items.map((r) => r.id)).toEqual(["a", "b", "c"]);
    expect(result.current.hasMore).toBe(false);

    // Nothing left: further calls do not hit the network.
    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses '?' for a URL without a query string and encodes the cursor", async () => {
    fetchMock.mockResolvedValueOnce(page([], null));
    const { result } = renderList({ url: "/api/rows", initialCursor: "a b/=" });
    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenCalledWith("/api/rows?cursor=a%20b%2F%3D", expect.anything());
  });

  it("reports loading and ignores overlapping calls while a page is in flight", async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);
    const { result } = renderList();

    let first!: Promise<void>;
    act(() => {
      first = result.current.loadMore();
    });
    expect(result.current.status).toBe("loading");
    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      pending.resolve(page(["a"], null));
      await first;
    });
    expect(result.current.status).toBe("idle");
    expect(result.current.items).toEqual([{ id: "a" }]);
  });

  it("surfaces the server message, then recovers on retry", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Database unavailable" }), { status: 503 }))
      .mockResolvedValueOnce(page(["a"], null));
    const { result } = renderList();

    await act(() => result.current.loadMore());
    expect(result.current).toMatchObject({ status: "error", error: "Database unavailable", items: [], hasMore: true });

    await act(() => result.current.loadMore());
    expect(result.current).toMatchObject({ status: "idle", error: null, items: [{ id: "a" }], hasMore: false });
  });

  it.each([
    ["a non-JSON error body", () => new Response("<html>oops</html>", { status: 500 })],
    ["an empty message", () => new Response(JSON.stringify({ message: "" }), { status: 500 })],
  ])("falls back to a generic error for %s", async (_label, res) => {
    fetchMock.mockResolvedValueOnce(res());
    const { result } = renderList();
    await act(() => result.current.loadMore());
    expect(result.current.error).toBe("Failed to load more files");
  });

  it("reports a network failure as an error", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { result } = renderList();
    await act(() => result.current.loadMore());
    expect(result.current).toMatchObject({ status: "error", error: "Failed to fetch" });
  });

  it("drops the loaded rows at once when the query changes, without fetching", async () => {
    fetchMock.mockResolvedValueOnce(page(["a"], "c2"));
    const { result, rerender } = renderList();
    await act(() => result.current.loadMore());
    rerender({ url: "/api/rows?q=x", initialCursor: "x1", resetToken: 2, parse });
    expect(result.current.items).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValueOnce(page(["x"], null));
    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/rows?q=x&cursor=x1", expect.anything());
    expect(result.current.items).toEqual([{ id: "x" }]);
  });

  it("re-fetches as many rows as were loaded when the first page changes", async () => {
    fetchMock.mockResolvedValueOnce(page(["a", "b"], "c2")).mockResolvedValueOnce(page(["c"], "c3"));
    const { result, rerender } = renderList();
    await act(() => result.current.loadMore());
    await act(() => result.current.loadMore());
    expect(result.current.items).toHaveLength(3);

    // After a mutation + router.refresh(): new first page, new cursor.
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(page(["a2", "b2"], "n2")).mockResolvedValueOnce(page(["c2"], "n3"));
    rerender({ url: "/api/rows?view=all", initialCursor: "n1", resetToken: 2, parse });

    // Old rows stay on screen until the fresh ones arrive.
    expect(result.current.items.map((r) => r.id)).toEqual(["a", "b", "c"]);
    await waitFor(() => expect(result.current.items.map((r) => r.id)).toEqual(["a2", "b2", "c2"]));
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([
      "/api/rows?view=all&cursor=n1",
      "/api/rows?view=all&cursor=n2",
    ]);
    expect(result.current.hasMore).toBe(true);

    // The refreshed cursor drives the next page.
    fetchMock.mockResolvedValueOnce(page(["d"], null));
    await act(() => result.current.loadMore());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/rows?view=all&cursor=n3", expect.anything());
  });

  it("falls back to the fresh first page when the re-fetch fails", async () => {
    fetchMock.mockResolvedValueOnce(page(["a"], "c2"));
    const { result, rerender } = renderList();
    await act(() => result.current.loadMore());

    fetchMock.mockRejectedValueOnce(new Error("offline"));
    rerender({ url: "/api/rows?view=all", initialCursor: "n1", resetToken: 2, parse });
    await waitFor(() => expect(result.current.items).toEqual([]));
    expect(result.current).toMatchObject({ status: "idle", error: null, hasMore: true });
  });

  it("does not fetch on a reset when nothing beyond the first page was loaded", async () => {
    const { rerender, result } = renderList();
    rerender({ url: "/api/rows?view=all", initialCursor: "n1", resetToken: 2, parse });
    await waitFor(() => expect(result.current.hasMore).toBe(true));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts the in-flight request on unmount and ignores its result", async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderList();
    act(() => {
      void result.current.loadMore();
    });
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    pending.resolve(page(["late"], null));
  });
});

describe("<LoadMore>", () => {
  type Props = React.ComponentProps<typeof LoadMore>;
  const renderFooter = (p: Partial<Props> = {}) => {
    const onLoadMore = vi.fn();
    const utils = setup(<LoadMore hasMore status="idle" onLoadMore={onLoadMore} loadedCount={50} {...p} />);
    return { ...utils, onLoadMore };
  };

  it("offers a Load more button that requests the next page", async () => {
    const { user, onLoadMore } = renderFooter({ noun: "photos" });
    await user.click(screen.getByRole("button", { name: "Load more photos" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("shows progress and the skeleton while loading, without a button", () => {
    renderFooter({ status: "loading", skeleton: <div data-testid="skeleton" /> });
    expect(screen.getByText("Loading more files…")).toBeInTheDocument();
    expect(screen.getByTestId("skeleton")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the error with a retry", async () => {
    const { user, onLoadMore } = renderFooter({ status: "error", error: "Database unavailable" });
    expect(screen.getByText("Database unavailable")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("falls back to a generic error naming the noun", () => {
    renderFooter({ status: "error", error: null, noun: "deleted files" });
    expect(screen.getByText("Failed to load more deleted files")).toBeInTheDocument();
  });

  it("announces the end of the list with the localized count", () => {
    renderFooter({ hasMore: false, loadedCount: 1234 });
    expect(screen.getByText(`End of list · ${(1234).toLocaleString()} files`)).toBeInTheDocument();
  });

  it("renders nothing for an empty, finished list", () => {
    const { container } = renderFooter({ hasMore: false, loadedCount: 0 });
    expect(container).toBeEmptyDOMElement();
  });

  describe("infinite scroll", () => {
    const observers: { callback: IntersectionObserverCallback; options?: IntersectionObserverInit; disconnect: ReturnType<typeof vi.fn> }[] = [];
    beforeEach(() => {
      observers.length = 0;
      vi.stubGlobal(
        "IntersectionObserver",
        class {
          disconnect = vi.fn();
          constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            observers.push({ callback, options, disconnect: this.disconnect });
          }
          observe() {}
          unobserve() {}
          takeRecords() {
            return [];
          }
        },
      );
    });
    const fire = (isIntersecting: boolean) =>
      act(() => observers.at(-1)!.callback([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver));

    it("loads the next page shortly before the sentinel scrolls into view", () => {
      const { onLoadMore } = renderFooter();
      expect(observers).toHaveLength(1);
      expect(observers[0].options).toEqual({ rootMargin: "0px 0px 800px 0px" });
      fire(false);
      expect(onLoadMore).not.toHaveBeenCalled();
      fire(true);
      expect(onLoadMore).toHaveBeenCalledTimes(1);
    });

    it("watches the surrounding scroll area instead of the window", () => {
      setup(
        <div data-slot="scroll-area-viewport" data-testid="viewport">
          <LoadMore hasMore status="idle" onLoadMore={vi.fn()} loadedCount={50} />
        </div>,
      );
      expect(observers[0].options?.root).toBe(screen.getByTestId("viewport"));
    });

    it("leaves loading to the button when auto is off", () => {
      renderFooter({ auto: false });
      expect(observers).toHaveLength(0);
      expect(screen.getByRole("button", { name: "Load more files" })).toBeInTheDocument();
    });

    it("re-arms after each page and disconnects the previous observer", () => {
      const { rerender, onLoadMore } = renderFooter();
      rerender(<LoadMore hasMore status="idle" onLoadMore={onLoadMore} loadedCount={100} />);
      expect(observers).toHaveLength(2);
      expect(observers[0].disconnect).toHaveBeenCalled();
    });

    it.each([
      ["loading", { status: "loading" as const }],
      ["failed", { status: "error" as const }],
      ["finished", { hasMore: false }],
    ])("does not observe while %s", (_label, props) => {
      renderFooter(props);
      expect(observers).toHaveLength(0);
    });

    it("disconnects on unmount", () => {
      const { unmount } = renderFooter();
      unmount();
      expect(observers[0].disconnect).toHaveBeenCalled();
    });
  });
});
