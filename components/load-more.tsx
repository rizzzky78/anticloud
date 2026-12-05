"use client";

import { useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { LoadStatus } from "@/hooks/use-infinite-list";

interface LoadMoreProps {
  hasMore: boolean;
  status: LoadStatus;
  error?: string | null;
  onLoadMore: () => void;
  /** Rows currently rendered; re-arms the observer after every page. */
  loadedCount: number;
  /** Plural noun for the status text, e.g. "files". */
  noun?: string;
  /** Placeholder rows shown while the next page loads. */
  skeleton?: React.ReactNode;
}

/**
 * Infinite-scroll footer: an IntersectionObserver sentinel that loads the next
 * page shortly before it scrolls into view, a "Load more" button fallback
 * (keyboard users, no-IO browsers), inline retry on errors and an end state.
 */
export function LoadMore({
  hasMore,
  status,
  error,
  onLoadMore,
  loadedCount,
  noun = "files",
  skeleton,
}: LoadMoreProps) {
  const sentinelRef = useRef<HTMLDivElement>(null);
  const armed = hasMore && status === "idle";

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !armed || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onLoadMore();
      },
      { rootMargin: "0px 0px 800px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [armed, loadedCount, onLoadMore]);

  if (!hasMore) {
    return loadedCount > 0 ? (
      <p className="py-2 text-center text-xs text-muted-foreground">
        End of list · {loadedCount.toLocaleString()} {noun}
      </p>
    ) : null;
  }

  return (
    <div className="flex flex-col gap-3">
      {status === "loading" && skeleton}
      <div ref={sentinelRef} className="flex min-h-10 items-center justify-center" aria-live="polite">
        {status === "error" ? (
          <div className="flex flex-col items-center gap-2 text-center">
            <p className="text-sm text-destructive">{error || `Failed to load more ${noun}`}</p>
            <Button variant="outline" size="sm" onClick={onLoadMore}>
              Try again
            </Button>
          </div>
        ) : status === "loading" ? (
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="size-3.5 animate-spin" />
            Loading more {noun}…
          </span>
        ) : (
          <Button variant="outline" size="sm" onClick={onLoadMore} className="h-10 md:h-8">
            Load more {noun}
          </Button>
        )}
      </div>
    </div>
  );
}
