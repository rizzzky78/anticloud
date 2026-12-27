"use client";

import Link from "next/link";
import { format, parseISO } from "date-fns";
import { Bar, BarChart, CartesianGrid, Label, LabelList, Pie, PieChart, XAxis, YAxis } from "recharts";
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart";
import { formatBytes } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Byte counts arrive as decimal strings (BigInt-safe) from the server. */
const fmt = (bytes: number) => formatBytes(String(bytes));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function TooltipRow({ color, label, value }: { color?: string; label: string; value: string }) {
  return (
    <div className="flex w-full items-center gap-2">
      {color && <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: color }} />}
      <span className="text-muted-foreground">{label}</span>
      <span className="ml-auto pl-3 font-mono font-medium text-foreground tabular-nums">{value}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Quota donut                                                         */
/* ------------------------------------------------------------------ */

const usageConfig = {
  live: { label: "Files", color: "var(--chart-1)" },
  trash: { label: "Recycle bin", color: "var(--chart-4)" },
  versions: { label: "Versions", color: "var(--chart-2)" },
  free: { label: "Free", color: "var(--muted)" },
} satisfies ChartConfig;

type UsageKey = keyof typeof usageConfig;

export function UsageDonut({
  live,
  trash,
  versions,
  quota,
}: {
  live: string;
  trash: string;
  versions: string;
  /** Null when unlimited. */
  quota: string | null;
}) {
  const used = Number(live) + Number(trash) + Number(versions);
  const limit = quota === null ? null : Number(quota);
  const percent = limit && limit > 0 ? (used / limit) * 100 : null;
  const nearFull = percent !== null && percent > 90;

  const values: Record<UsageKey, number> = {
    live: Number(live),
    trash: Number(trash),
    versions: Number(versions),
    free: limit === null ? 0 : Math.max(0, limit - used),
  };
  const slices = (Object.keys(values) as UsageKey[])
    .filter((key) => values[key] > 0)
    .map((key) => ({ key, bytes: values[key], fill: `var(--color-${key})` }));
  // Nothing stored and no quota: draw an empty track so the ring keeps its shape.
  const empty = slices.length === 0;
  const data = empty ? [{ key: "free" as const, bytes: 1, fill: "var(--color-free)" }] : slices;

  const summary =
    `${fmt(used)} used` +
    (limit !== null && percent !== null ? ` of ${fmt(limit)} (${percent.toFixed(1)}%)` : ", no limit") +
    `. Files ${fmt(values.live)}, recycle bin ${fmt(values.trash)}, versions ${fmt(values.versions)}.`;

  const legend: UsageKey[] = limit === null ? ["live", "trash", "versions"] : ["live", "trash", "versions", "free"];

  return (
    <div className="flex flex-col items-center gap-4">
      <ChartContainer
        config={usageConfig}
        role="img"
        aria-label={summary}
        className="aspect-square w-full max-w-56"
      >
        <PieChart accessibilityLayer={false}>
          {!empty && (
            <ChartTooltip
              cursor={false}
              content={
                <ChartTooltipContent
                  hideLabel
                  formatter={(value, _name, item) => {
                    const key = (item.payload as { key: UsageKey }).key;
                    return (
                      <TooltipRow
                        color={item.payload?.fill}
                        label={String(usageConfig[key].label)}
                        value={fmt(Number(value))}
                      />
                    );
                  }}
                />
              }
            />
          )}
          <Pie
            data={data}
            dataKey="bytes"
            nameKey="key"
            innerRadius="68%"
            outerRadius="100%"
            paddingAngle={slices.length > 1 ? 2 : 0}
            cornerRadius={4}
            strokeWidth={0}
            isAnimationActive={false}
          >
            <Label
              content={({ viewBox }) => {
                if (!viewBox || !("cx" in viewBox) || !("cy" in viewBox)) return null;
                const { cx, cy } = viewBox as { cx: number; cy: number };
                return (
                  <text x={cx} y={cy} textAnchor="middle" dominantBaseline="middle">
                    <tspan
                      x={cx}
                      y={cy - 6}
                      className={cn("text-2xl font-semibold tabular-nums", nearFull ? "fill-destructive" : "fill-foreground")}
                    >
                      {percent !== null ? `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%` : fmt(used)}
                    </tspan>
                    <tspan x={cx} y={cy + 16} className="fill-muted-foreground text-xs">
                      {percent !== null ? `of ${fmt(limit!)}` : "used · no limit"}
                    </tspan>
                  </text>
                );
              }}
            />
          </Pie>
        </PieChart>
      </ChartContainer>

      <ul className="grid w-full grid-cols-2 gap-2 text-sm">
        {legend.map((key) => (
          <li key={key} className="flex min-w-0 items-start gap-2 rounded-lg border p-2.5">
            <span
              aria-hidden
              className={cn("mt-1 size-2.5 shrink-0 rounded-[2px]", key === "free" && "ring-1 ring-border")}
              style={{ background: usageConfig[key].color }}
            />
            <span className="min-w-0">
              <span className="block text-xs text-muted-foreground">{usageConfig[key].label}</span>
              <span className="block font-semibold tabular-nums">{fmt(values[key])}</span>
              {key === "trash" && values.trash > 0 && (
                <Link href="/trash" className="-my-1 inline-block py-1 text-xs text-primary hover:underline">
                  Free up space
                </Link>
              )}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Horizontal byte bars (categories, top users)                        */
/* ------------------------------------------------------------------ */

const CATEGORY_COLORS: Record<string, string> = {
  Images: "var(--chart-1)",
  Videos: "var(--chart-2)",
  Documents: "var(--chart-3)",
  Audio: "var(--chart-4)",
  Archives: "var(--chart-5)",
  Other: "var(--muted-foreground)",
};

export interface BytesRow {
  label: string;
  bytes: string;
  files?: number;
}

function BytesBarChart({
  rows,
  colorFor,
  ariaLabel,
  emptyText,
}: {
  rows: BytesRow[];
  colorFor: (label: string) => string;
  ariaLabel: string;
  emptyText: string;
}) {
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{emptyText}</p>;

  const data = rows.map((r) => ({
    label: r.label,
    bytes: Number(r.bytes),
    files: r.files,
    size: fmt(Number(r.bytes)),
    fill: colorFor(r.label),
  }));
  const summary =
    `${ariaLabel}: ` +
    data.map((d) => `${d.label} ${d.size}${d.files !== undefined ? `, ${plural(d.files, "file")}` : ""}`).join("; ");

  return (
    <ChartContainer
      config={{ bytes: { label: "Size" } }}
      role="img"
      aria-label={summary}
      className="aspect-auto w-full"
      style={{ height: data.length * 40 + 8 }}
    >
      <BarChart data={data} layout="vertical" margin={{ left: 0, right: 64, top: 4, bottom: 4 }} accessibilityLayer={false}>
        <XAxis type="number" dataKey="bytes" hide />
        <YAxis
          type="category"
          dataKey="label"
          tickLine={false}
          axisLine={false}
          width={92}
          tickFormatter={(v: string) => (v.length > 13 ? `${v.slice(0, 12)}…` : v)}
        />
        <ChartTooltip
          cursor={false}
          content={
            <ChartTooltipContent
              hideLabel
              formatter={(value, _name, item) => {
                const row = item.payload as (typeof data)[number];
                return (
                  <div className="grid w-full gap-1">
                    <TooltipRow color={row.fill} label={row.label} value={fmt(Number(value))} />
                    {row.files !== undefined && <TooltipRow label="Files" value={row.files.toLocaleString()} />}
                  </div>
                );
              }}
            />
          }
        />
        <Bar dataKey="bytes" radius={4} barSize={22} minPointSize={2} isAnimationActive={false}>
          <LabelList dataKey="size" position="right" offset={8} className="fill-foreground tabular-nums" fontSize={12} />
        </Bar>
      </BarChart>
    </ChartContainer>
  );
}

export function CategoryChart({ rows, ariaLabel }: { rows: BytesRow[]; ariaLabel: string }) {
  return (
    <BytesBarChart
      rows={rows}
      ariaLabel={ariaLabel}
      emptyText="No files yet."
      colorFor={(label) => CATEGORY_COLORS[label] ?? CATEGORY_COLORS.Other}
    />
  );
}

export function TopUsersChart({ rows }: { rows: BytesRow[] }) {
  return (
    <BytesBarChart
      rows={rows}
      ariaLabel="Top users by storage"
      emptyText="No usage yet."
      colorFor={() => "var(--chart-1)"}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Upload activity (last 30 days)                                      */
/* ------------------------------------------------------------------ */

const activityConfig = {
  bytes: { label: "Uploaded", color: "var(--chart-1)" },
} satisfies ChartConfig;

export interface ActivityDay {
  /** YYYY-MM-DD */
  day: string;
  files: number;
  bytes: string;
}

export function UploadActivityChart({ days }: { days: ActivityDay[] }) {
  const data = days.map((d) => ({ day: d.day, files: d.files, bytes: Number(d.bytes) }));
  const totalFiles = data.reduce((acc, d) => acc + d.files, 0);
  const totalBytes = data.reduce((acc, d) => acc + d.bytes, 0);

  if (totalFiles === 0) {
    return <p className="text-sm text-muted-foreground">No uploads in the last 30 days.</p>;
  }

  const busiest = data.reduce((a, b) => (b.bytes > a.bytes ? b : a));
  const summary =
    `${plural(totalFiles, "file")} uploaded in the last 30 days, ${fmt(totalBytes)} in total. ` +
    `Busiest day ${format(parseISO(busiest.day), "MMMM d")} with ${fmt(busiest.bytes)}.`;

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        <span className="font-semibold text-foreground tabular-nums">{plural(totalFiles, "file")}</span> ·{" "}
        <span className="font-semibold text-foreground tabular-nums">{fmt(totalBytes)}</span>
      </p>
      <ChartContainer config={activityConfig} role="img" aria-label={summary} className="aspect-auto h-52 w-full">
        <BarChart data={data} margin={{ left: 0, right: 0, top: 12, bottom: 0 }} accessibilityLayer={false}>
          <CartesianGrid vertical={false} />
          <XAxis
            dataKey="day"
            tickLine={false}
            axisLine={false}
            tickMargin={8}
            minTickGap={24}
            tickFormatter={(v: string) => format(parseISO(v), "MMM d")}
          />
          <YAxis
            tickLine={false}
            axisLine={false}
            width={56}
            tickCount={4}
            tickFormatter={(v: number) => fmt(v)}
          />
          <ChartTooltip
            cursor={false}
            content={
              <ChartTooltipContent
                labelFormatter={(v) => format(parseISO(String(v)), "EEE, MMM d")}
                formatter={(value, _name, item) => {
                  const row = item.payload as (typeof data)[number];
                  return (
                    <div className="grid w-full gap-1">
                      <TooltipRow color="var(--color-bytes)" label="Uploaded" value={fmt(Number(value))} />
                      <TooltipRow label="Files" value={row.files.toLocaleString()} />
                    </div>
                  );
                }}
              />
            }
          />
          <Bar dataKey="bytes" fill="var(--color-bytes)" radius={[3, 3, 0, 0]} isAnimationActive={false} />
        </BarChart>
      </ChartContainer>
    </div>
  );
}
