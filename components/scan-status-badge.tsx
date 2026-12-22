import type { ScanStatus } from "@prisma/client";
import { Loader2, ShieldAlert, ShieldOff, ShieldQuestion } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ScanBlock } from "@/lib/api/types";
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

/** Why content actions are unavailable for this viewer, or null when they are not. */
export function scanBlockReason(block: ScanBlock, status: ScanStatus | null | undefined): string | null {
  if (block === "INFECTED") return "Blocked: the antivirus scanner flagged this file as malware";
  if (block === "SCAN_PENDING") {
    return status === "FAILED"
      ? "Unavailable: the virus scan failed. An administrator can rescan it"
      : "Available once the virus scan finishes";
  }
  return null;
}

/**
 * Wraps an action control that the antivirus gate disabled, so the reason shows
 * on hover and keyboard focus (a disabled button receives neither itself).
 * Without a reason the child renders unchanged.
 */
export function ScanBlockedAction({
  reason,
  children,
  className,
}: {
  reason: string | null;
  children: React.ReactNode;
  className?: string;
}) {
  if (!reason) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} aria-label={reason} className={cn("inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50", className)}>
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
    </Tooltip>
  );
}
