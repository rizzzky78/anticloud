"use client";

import { useMounted } from "@/hooks/use-client-value";
import { format } from "date-fns";
import { formatDate, formatRelativeDate } from "@/lib/format";

interface RelativeDateProps {
  iso: string;
  className?: string;
}

/**
 * A date in the visitor's own time zone. The server does not know that zone, so the server
 * render and the hydration render both show the UTC day, and the local day follows after mount.
 */
export function LocalDate({ iso, pattern = "MMM d, yyyy" }: { iso: string; pattern?: string }) {
  const mounted = useMounted();
  const date = new Date(iso);
  const shown = mounted ? date : new Date(date.getTime() + date.getTimezoneOffset() * 60_000);
  return <time dateTime={iso}>{format(shown, pattern)}</time>;
}

/**
 * Renders a relative timestamp ("3 days ago") without triggering a hydration
 * mismatch. Relative formatting is computed against "now", which differs
 * between the server render and client hydration, so the first client render
 * must match the server markup exactly. We render the deterministic absolute
 * date on the server and initial client render, then swap to the relative
 * string after mount.
 */
export function RelativeDate({ iso, className }: RelativeDateProps) {
  const mounted = useMounted();

  return (
    <span className={className} title={formatDate(iso)} suppressHydrationWarning>
      {mounted ? formatRelativeDate(iso) : formatDate(iso)}
    </span>
  );
}
