import Link from "next/link";
import { redirect } from "next/navigation";
import { HardDriveIcon } from "lucide-react";
import { getCurrentUser } from "@/lib/auth-context";
import { db } from "@/lib/db";
import { getQuotaStatus, usageByCategory, usageByOwner, type CategoryUsage } from "@/lib/quota";
import { listOwnDuplicateGroups } from "@/lib/duplicates";
import { formatBytes } from "@/lib/format";
import { getFileIcon } from "@/components/file-list-types";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { CategoryChart, TopUsersChart, UploadActivityChart, UsageDonut } from "@/components/storage-charts";
import { PageHeader } from "@/components/page-header";

export const dynamic = "force-dynamic";

function categoryRows(rows: CategoryUsage[]) {
  return rows.map((r) => ({ label: r.category, bytes: r.bytes.toString(), files: r.files }));
}

export default async function StoragePage() {
  const session = await getCurrentUser();
  if (!session) redirect("/sign-in");

  const userId = session.user.id;
  const role = session.user.role as string;
  const isAdmin = role === "ADMIN" || role === "SUPERADMIN";

  const [status, categories, largest, duplicateGroups, activity] = await Promise.all([
    getQuotaStatus(userId),
    usageByCategory(userId),
    db.file.findMany({
      where: { ownerId: userId, deletedAt: null },
      orderBy: { size: "desc" },
      take: 10,
      select: { id: true, displayName: true, mimeType: true, size: true, folderPath: true },
    }),
    listOwnDuplicateGroups(userId),
    // Uploads per day over the last 30 days (zero-filled), live files only.
    db.$queryRaw<{ day: string; files: bigint; bytes: bigint | null }[]>`
      SELECT
        to_char(d.day, 'YYYY-MM-DD') AS day,
        COUNT(f.id) AS files,
        COALESCE(SUM(f.size), 0) AS bytes
      FROM generate_series((current_date - 29)::timestamp, current_date::timestamp, interval '1 day') AS d(day)
      LEFT JOIN "file" f
        ON f."ownerId" = ${userId}
        AND f."deletedAt" IS NULL
        AND f."createdAt" >= d.day
        AND f."createdAt" < d.day + interval '1 day'
      GROUP BY d.day
      ORDER BY d.day
    `,
  ]);
  const reclaimable = duplicateGroups.reduce((acc, g) => acc + BigInt(g.wasted), BigInt(0));

  const admin = isAdmin
    ? await (async () => {
        const [systemCategories, byOwner, totals] = await Promise.all([
          usageByCategory(null),
          usageByOwner(),
          db.$queryRaw<{ files: bigint; users: bigint; bytes: bigint | null }[]>`
            SELECT
              (SELECT COUNT(*) FROM "file" WHERE "deletedAt" IS NULL) AS files,
              (SELECT COUNT(*) FROM "user") AS users,
              (SELECT COALESCE(SUM(size), 0) FROM "file") + (SELECT COALESCE(SUM(size), 0) FROM file_version) AS bytes
          `,
        ]);
        const topIds = [...byOwner.entries()]
          .sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0))
          .slice(0, 10);
        const names = await db.user.findMany({
          where: { id: { in: topIds.map(([id]) => id) } },
          select: { id: true, name: true },
        });
        const nameById = new Map(names.map((n) => [n.id, n.name]));
        return {
          systemCategories,
          top: topIds.map(([id, bytes]) => ({ id, name: nameById.get(id) ?? "Unknown", bytes })),
          files: Number(totals[0]?.files ?? 0),
          users: Number(totals[0]?.users ?? 0),
          bytes: BigInt(totals[0]?.bytes ?? 0),
        };
      })()
    : null;

  const used = status.total;
  const quota = status.quota;

  return (
    <div className="flex flex-1 flex-col gap-6">
      <PageHeader
        icon={<HardDriveIcon />}
        title="Storage"
        description="How much space your files use, and what is taking it up."
      />

      <div className="grid gap-4 @3xl/main:grid-cols-3">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">Your usage</CardTitle>
            <CardDescription>
              {formatBytes(used.toString())} used
              {quota !== null ? ` of ${formatBytes(quota.toString())}` : " · no limit"}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <UsageDonut
              live={status.live.toString()}
              trash={status.trash.toString()}
              versions={status.versions.toString()}
              quota={quota === null ? null : quota.toString()}
            />
          </CardContent>
        </Card>

        <Card className="min-w-0 @3xl/main:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">By type</CardTitle>
            <CardDescription>Your live files</CardDescription>
          </CardHeader>
          <CardContent>
            <CategoryChart rows={categoryRows(categories)} ariaLabel="Your storage by file type" />
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 @5xl/main:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">Upload activity</CardTitle>
            <CardDescription>Files you uploaded in the last 30 days</CardDescription>
          </CardHeader>
          <CardContent>
            <UploadActivityChart
              days={activity.map((d) => ({ day: d.day, files: Number(d.files), bytes: BigInt(d.bytes ?? 0).toString() }))}
            />
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardHeader>
            <CardTitle className="text-base">Largest files</CardTitle>
            <CardDescription>Your ten biggest files</CardDescription>
          </CardHeader>
          <CardContent>
            {largest.length === 0 ? (
              <p className="text-sm text-muted-foreground">No files yet.</p>
            ) : (
              <ScrollArea className="max-h-96">
              <ul className="divide-y">
                {largest.map((f) => {
                  const Icon = getFileIcon(f.mimeType);
                  return (
                    <li key={f.id} className="flex min-h-11 items-center justify-between gap-3 py-2">
                      <Link
                        href={`/files/${f.id}`}
                        className="group/file flex min-w-0 items-center gap-3 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                      >
                        <Icon className="size-4 shrink-0 text-muted-foreground" />
                        <span className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-3">
                          <span className="truncate text-sm font-medium group-hover/file:underline">
                            {f.displayName}
                          </span>
                          <span className="truncate font-mono text-xs text-muted-foreground">
                            {f.folderPath}
                          </span>
                        </span>
                      </Link>
                      <span className="shrink-0 text-sm text-muted-foreground tabular-nums">
                        {formatBytes(f.size.toString())}
                      </span>
                    </li>
                  );
                })}
              </ul>
              </ScrollArea>
            )}
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Duplicate files</CardTitle>
          <CardDescription>
            {duplicateGroups.length === 0
              ? "No identical copies among your files."
              : `Identical copies you own — about ${formatBytes(reclaimable.toString())} could be freed by keeping one of each.`}
          </CardDescription>
        </CardHeader>
        {duplicateGroups.length > 0 && (
          <CardContent>
            <ScrollArea className="max-h-[28rem]">
            <ul className="space-y-4">
              {duplicateGroups.map((g) => (
                <li key={g.sha256} className="space-y-1.5">
                  <p className="text-xs break-all text-muted-foreground">
                    {g.files.length} copies · {formatBytes(g.size)} each ·{" "}
                    <span className="font-mono">{g.sha256.slice(0, 12)}…</span>
                  </p>
                  <ul className="divide-y rounded-lg border">
                    {g.files.map((f) => (
                      <li key={f.id} className="flex min-h-11 flex-col justify-center gap-0.5 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                        <Link href={`/files/${f.id}`} className="min-w-0 truncate text-sm font-medium hover:underline">
                          {f.displayName}
                        </Link>
                        <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{f.folderPath}</span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
            </ScrollArea>
          </CardContent>
        )}
      </Card>

      {admin && (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">System</h2>
          <div className="grid grid-cols-1 gap-3 min-[400px]:grid-cols-3 sm:gap-4">
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Total stored</CardDescription>
                <CardTitle className="text-xl tabular-nums sm:text-2xl">{formatBytes(admin.bytes.toString())}</CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Live files</CardDescription>
                <CardTitle className="text-xl tabular-nums sm:text-2xl">{admin.files.toLocaleString()}</CardTitle>
              </CardHeader>
            </Card>
            <Card>
              <CardHeader className="pb-2">
                <CardDescription>Users</CardDescription>
                <CardTitle className="text-xl tabular-nums sm:text-2xl">{admin.users.toLocaleString()}</CardTitle>
              </CardHeader>
            </Card>
          </div>
          <div className="grid gap-4 @3xl/main:grid-cols-2">
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="text-base">Top users by storage</CardTitle>
                <CardDescription>Files, recycle bin and versions</CardDescription>
              </CardHeader>
              <CardContent>
                <TopUsersChart rows={admin.top.map((u) => ({ label: u.name, bytes: u.bytes.toString() }))} />
              </CardContent>
            </Card>
            <Card className="min-w-0">
              <CardHeader>
                <CardTitle className="text-base">Storage by type</CardTitle>
                <CardDescription>All live files</CardDescription>
              </CardHeader>
              <CardContent>
                <CategoryChart rows={categoryRows(admin.systemCategories)} ariaLabel="System storage by file type" />
              </CardContent>
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}
