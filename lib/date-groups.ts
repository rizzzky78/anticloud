import { format, isSameMonth, isSameWeek, isToday, isYesterday } from "date-fns";

/** Section keys the server gives to rows sorted by date (`backend/crates/core/src/files/list.rs`). */
const DATE_KEY = /^(today|yesterday|this_week|this_month|\d{4}-\d{2})$/;

/**
 * The date section of a file in the visitor's own time zone. The server groups by UTC days, so
 * around midnight its "Today" can be the visitor's "Yesterday". Other sections (search results,
 * sorted by name) stay as they are.
 */
export function localDateGroup(
  iso: string,
  server: { key: string; label: string },
): { key: string; label: string } {
  if (!DATE_KEY.test(server.key)) return server;
  const date = new Date(iso);
  const now = new Date();
  if (isToday(date)) return { key: "today", label: "Today" };
  if (isYesterday(date)) return { key: "yesterday", label: "Yesterday" };
  if (isSameWeek(date, now, { weekStartsOn: 1 })) return { key: "this_week", label: "This Week" };
  if (isSameMonth(date, now)) return { key: "this_month", label: "This Month" };
  return { key: format(date, "yyyy-MM"), label: format(date, "MMMM yyyy") };
}
