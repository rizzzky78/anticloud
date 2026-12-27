"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { ScanStatus } from "@prisma/client";
import { Check, Copy, Fingerprint, Files, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { getFileIntegrity } from "@/actions/duplicates";
import { unwrap } from "@/lib/result";
import type { DuplicateFile } from "@/lib/api/types";
import { formatRelativeDate } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Antivirus facts of the current content (plan/phase-25). */
export interface FileScanInfo {
  status: ScanStatus | null;
  engine: string | null;
  scannedAt: string | null;
}

const SCAN_TEXT: Record<ScanStatus, string> = {
  CLEAN: "Clean",
  PENDING: "Scanning…",
  INFECTED: "Blocked: malware",
  FAILED: "Scan failed",
  SKIPPED: "Not scanned (too large)",
};

/** "Clean · ClamAV 1.4.1/27490 · scanned 2 minutes ago", or just the status. */
export function scanSummary(scan: FileScanInfo): string | null {
  if (!scan.status) return null;
  const parts = [SCAN_TEXT[scan.status]];
  if (scan.status === "CLEAN" || scan.status === "INFECTED") {
    if (scan.engine) parts.push(scan.engine);
    if (scan.scannedAt) parts.push(`scanned ${formatRelativeDate(scan.scannedAt)}`);
  }
  return parts.join(" · ");
}

/** SHA-256 checksum, antivirus verdict and identical-content files the viewer can open. */
export function FileIntegrity({
  fileId,
  version,
  scan,
}: {
  fileId: string;
  version: number;
  scan?: FileScanInfo;
}) {
  const [sha256, setSha256] = useState<string | null | undefined>(undefined);
  const [duplicates, setDuplicates] = useState<DuplicateFile[]>([]);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getFileIntegrity({ fileId }).then(unwrap)
      .then((res) => {
        if (cancelled) return;
        setFailed(false);
        setSha256(res.sha256);
        setDuplicates(res.duplicates);
      })
      .catch(() => {
        if (cancelled) return;
        setFailed(true);
        setSha256(null);
      });
    return () => {
      cancelled = true;
    };
  }, [fileId, version]);

  if (sha256 === undefined) return null;

  const copy = async () => {
    if (!sha256) return;
    try {
      await navigator.clipboard.writeText(sha256);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable (insecure context); the value stays selectable.
    }
  };

  return (
    <div className="space-y-3 rounded-lg border p-4">
      <div className="space-y-1">
        <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
          <Fingerprint className="size-3.5" /> SHA-256
        </p>
        {sha256 ? (
          <div className="flex items-start gap-2">
            <code className="flex-1 break-all rounded bg-muted/50 px-2 py-1 text-[11px] font-mono select-all">
              {sha256}
            </code>
            <Button variant="ghost" size="icon" className="size-7 shrink-0" onClick={copy} title="Copy checksum">
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            </Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            {failed
              ? "The checksum could not be loaded. Reload the page to try again."
              : "Not computed yet for this file."}
          </p>
        )}
      </div>

      {scan && scanSummary(scan) && (
        <div className="space-y-1">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            <ShieldCheck className="size-3.5" /> Antivirus
          </p>
          <p
            className={cn(
              "text-xs break-words",
              scan.status === "INFECTED" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {scanSummary(scan)}
          </p>
        </div>
      )}

      {duplicates.length > 0 && (
        <div className="space-y-1.5">
          <p className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
            <Files className="size-3.5" /> Identical files ({duplicates.length})
          </p>
          <ScrollArea className="max-h-40">
          <ul className="space-y-1">
            {duplicates.map((d) => (
              <li key={d.id} className="text-sm">
                <Link href={`/files/${d.id}`} className="hover:underline font-medium">
                  {d.displayName}
                </Link>
                <span className="text-xs text-muted-foreground">
                  {" "}
                  · {d.folderPath}
                  {d.ownerName ? ` · ${d.ownerName}` : ""}
                </span>
              </li>
            ))}
          </ul>
          </ScrollArea>
        </div>
      )}
    </div>
  );
}
