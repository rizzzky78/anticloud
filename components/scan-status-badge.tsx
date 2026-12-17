import type { ScanStatus } from "@prisma/client";
import { Loader2, ShieldAlert, ShieldOff, ShieldQuestion } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

/** Badge text for every status that shows one; CLEAN and null show nothing. */
export const SCAN_STATUS_LABEL: Partial<Record<ScanStatus, string>> = {
  PENDING: "Scanning…",
  INFECTED: "Blocked: malware",
  FAILED: "Scan failed",
  SKIPPED: "Not scanned",
};

/**
 * Antivirus status chip (plan/phase-25). Renders nothing for clean or
 * never-scanned content, so files without a finding look exactly as before.
 */
export function ScanStatusBadge({
  status,
  className,
}: {
  status: ScanStatus | null | undefined;
  className?: string;
}) {
  if (!status || status === "CLEAN") return null;
  const label = SCAN_STATUS_LABEL[status];
  if (!label) return null;

  if (status === "INFECTED") {
    return (
      <Badge variant="destructive" className={className}>
        <ShieldAlert aria-hidden="true" /> {label}
      </Badge>
    );
  }
  const Icon = status === "PENDING" ? Loader2 : status === "FAILED" ? ShieldQuestion : ShieldOff;
  return (
    <Badge variant="outline" className={cn("text-muted-foreground", className)}>
      <Icon aria-hidden="true" className={cn(status === "PENDING" && "animate-spin")} /> {label}
    </Badge>
  );
}
