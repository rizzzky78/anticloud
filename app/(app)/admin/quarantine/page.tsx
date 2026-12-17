import { notFound } from "next/navigation";
import { ShieldAlertIcon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { db } from "@/lib/db";
import { clamavEnabled } from "@/lib/env";
import { PageHeader } from "@/components/page-header";
import { QuarantineClient, type QuarantinedFile } from "./quarantine-client";

export const dynamic = "force-dynamic";

/** ponytail: one page of flagged files; add pagination if a quarantine ever outgrows it. */
const MAX_ROWS = 500;

export default async function AdminQuarantinePage() {
  const session = await getCurrentUser();
  const currentUser = session?.user;

  /** The quarantine is restricted to SUPERADMIN, like the other content consoles. */
  if (!currentUser || currentUser.role !== "SUPERADMIN") {
    notFound();
  }

  const files = await db.file.findMany({
    where: { scanStatus: { in: ["INFECTED", "FAILED"] } },
    select: {
      id: true,
      displayName: true,
      mimeType: true,
      size: true,
      ownerId: true,
      contentUploadedById: true,
      scanStatus: true,
      scanSignature: true,
      scannedAt: true,
      scanEngine: true,
      deletedAt: true,
      createdAt: true,
    },
    orderBy: [{ scannedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
    take: MAX_ROWS,
  });

  /** File.contentUploadedById has no relation, so owners and uploaders resolve in one lookup. */
  const userIds = [
    ...new Set(
      files.flatMap((f) => [f.ownerId, f.contentUploadedById ?? f.ownerId]).filter(
        (id): id is string => !!id,
      ),
    ),
  ];
  const users = await db.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true },
  });
  const userById = new Map(users.map((u) => [u.id, { name: u.name, email: u.email }]));

  const serialized: QuarantinedFile[] = files.map((f) => ({
    id: f.id,
    displayName: f.displayName,
    mimeType: f.mimeType,
    size: f.size.toString(),
    scanStatus: f.scanStatus === "INFECTED" ? "INFECTED" : "FAILED",
    scanSignature: f.scanSignature,
    scannedAt: f.scannedAt ? f.scannedAt.toISOString() : null,
    scanEngine: f.scanEngine,
    inRecycleBin: f.deletedAt !== null,
    owner: f.ownerId ? (userById.get(f.ownerId) ?? null) : null,
    uploader: (() => {
      const id = f.contentUploadedById ?? f.ownerId;
      return id ? (userById.get(id) ?? null) : null;
    })(),
  }));

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<ShieldAlertIcon />}
        title="Quarantine"
        description="Files the antivirus scanner flagged or could not scan. Rescan, release false positives, or delete them."
      />

      <QuarantineClient initialFiles={serialized} scannerEnabled={clamavEnabled} />
    </div>
  );
}
