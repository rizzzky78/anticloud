import { notFound } from "next/navigation";
import { ShieldAlertIcon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { api, call } from "@/lib/api/client";
import { PageHeader } from "@/components/page-header";
import { QuarantineClient, type QuarantinedFile } from "./quarantine-client";

export const dynamic = "force-dynamic";

export default async function AdminQuarantinePage() {
  const session = await getCurrentUser();
  const currentUser = session?.user;

  /** The quarantine is restricted to SUPERADMIN, like the other content consoles. */
  if (!currentUser || currentUser.role !== "SUPERADMIN") {
    notFound();
  }

  /** Flagged files (INFECTED or FAILED, newest verdict first, at most 500) and the scanner state. */
  const page = await call(api.GET("/api/v1/admin/quarantine"));

  const serialized: QuarantinedFile[] = page.files.map((f) => ({
    id: f.id,
    displayName: f.displayName,
    mimeType: f.mimeType,
    size: f.size,
    scanStatus: f.scanStatus === "INFECTED" ? "INFECTED" : "FAILED",
    scanSignature: f.scanSignature ?? null,
    scannedAt: f.scannedAt ?? null,
    scanEngine: f.scanEngine ?? null,
    inRecycleBin: f.inRecycleBin,
    owner: f.owner ?? null,
    uploader: f.uploader ?? null,
  }));

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<ShieldAlertIcon />}
        title="Quarantine"
        description="Files the antivirus scanner flagged or could not scan. Rescan, release false positives, or delete them."
      />

      <QuarantineClient initialFiles={serialized} scannerEnabled={page.scannerEnabled} />
    </div>
  );
}
