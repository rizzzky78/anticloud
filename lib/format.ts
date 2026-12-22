import { formatDistanceToNow, format } from "date-fns";

export function formatBytes(size: string): string {
  const bytes = Number(size);
  if (bytes === 0) return "0 B";
  const k = 1024;
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${units[i]}`;
}

export function formatRelativeDate(iso: string): string {
  return formatDistanceToNow(new Date(iso), { addSuffix: true });
}

/** True when an ISO time is now or in the past; false without one. */
export function isPast(iso: string | null | undefined): boolean {
  return !!iso && Date.parse(iso) <= Date.now();
}

export function formatDate(iso: string): string {
  return format(new Date(iso), "MMM d, yyyy");
}
