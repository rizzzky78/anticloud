"use client";

import { useEffect, useState, useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useChanged } from "@/hooks/use-changed";
import { listUrl } from "@/lib/list-query";

/**
 * Search box of a server-paged list. The term is written to `?q=` shortly after typing stops,
 * so the server component re-runs the search over every row, not only the loaded ones.
 * `applied` is the query the current first page was rendered with.
 */
export function useSearchQuery(applied: string) {
  const router = useRouter();
  const pathname = usePathname();
  const [term, setTerm] = useState(applied);
  const [sent, setSent] = useState(applied);
  const [isPending, startTransition] = useTransition();

  /** Changed by navigation (e.g. the sidebar link), not by this box: follow it. */
  if (useChanged(applied) && applied !== sent && !isPending) {
    setTerm(applied);
    setSent(applied);
  }

  useEffect(() => {
    const next = term.trim();
    if (next === sent) return;
    const t = setTimeout(() => {
      setSent(next);
      startTransition(() => router.replace(listUrl(pathname, next), { scroll: false }));
    }, 250);
    return () => clearTimeout(t);
  }, [term, sent, pathname, router]);

  return { term, setTerm, isPending };
}
