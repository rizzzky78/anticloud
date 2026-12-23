"use client";

import { useCallback, useEffect, useState } from "react";
import {
  CompressSettingsPanel,
  DEFAULT_COMPRESS_OPTIONS,
  FORMAT_OPTIONS,
  type CompressOptions,
} from "@/components/image-tools/compress-settings";
import { ImageBatchPanel } from "@/components/image-tools/image-batch-panel";
import { NumberInput } from "@/components/image-tools/setting-fields";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { useImageBatch, type BatchItem, type BatchResult, type ProcessContext } from "@/hooks/use-image-batch";
import { formatBytes } from "@/lib/format";
import type { CompressRequest, CompressResult } from "@/lib/image-tools/compress.worker";
import { FORMAT_LABEL, outputName, type OutputFormat } from "@/lib/image-tools/formats";
import { prepareSource } from "@/lib/image-tools/source";
import { createWorkerPool } from "@/lib/image-tools/worker-pool";

type Result = CompressResult & BatchResult;
type Item = BatchItem<Result>;
/** Choices for one image that replace the batch settings. */
type Override = Partial<Pick<CompressOptions, "format" | "quality">>;

/**
 * Leaves a core for the page, and stays low because each worker holds a whole
 * decoded image: about 200 MB for a 48-megapixel photo.
 */
function workerCount(): number {
  const spare = Math.max(1, (navigator.hardwareConcurrency || 2) - 1);
  return Math.min(spare, matchMedia("(pointer: coarse)").matches ? 2 : 3);
}

const createPool = () =>
  createWorkerPool<CompressRequest, CompressResult>(
    () => new Worker(new URL("../../lib/image-tools/compress.worker.ts", import.meta.url), { type: "module" }),
    { size: workerCount() },
  );

let pool: ReturnType<typeof createPool> | undefined;

function summaryOf(item: Item) {
  const result = item.result!;
  /** Rounded down, so 99.7% never reads as "100% smaller". */
  const change = Math.trunc((1 - result.blob.size / item.file.size) * 100);
  return (
    <span className="tabular-nums">
      {formatBytes(String(item.file.size))} → <span className="font-medium text-foreground">{formatBytes(String(result.blob.size))}</span>
      {result.keptOriginal
        ? " · original kept, it was smaller"
        : change >= 0
          ? ` · ${change}% smaller`
          : ` · ${-change}% larger`}
      {` · ${FORMAT_LABEL[result.format]} ${result.width}×${result.height}`}
      {result.target && !result.target.fits && (
        <span className="text-destructive"> · could not reach the maximum size; try resizing</span>
      )}
      {result.target?.fits && !result.keptOriginal && ` · quality ${result.target.quality}`}
    </span>
  );
}

export function CompressClient() {
  const batch = useImageBatch<Result>();
  const [options, setOptions] = useState(DEFAULT_COMPRESS_OPTIONS);
  const [overrides, setOverrides] = useState<Record<string, Override>>({});

  useEffect(() => () => pool?.dispose(), []);

  const optionsFor = (item: Item): CompressOptions => ({ ...options, ...overrides[item.id] });
  const settingsKeyOf = (item: Item) => JSON.stringify(optionsFor(item));

  const override = (item: Item, change: Override) =>
    setOverrides((prev) => ({ ...prev, [item.id]: { ...prev[item.id], ...change } }));

  const process = useCallback(async (item: Item, { suffix, ...settings }: CompressOptions, context: ProcessContext) => {
    pool ??= createPool();
    const { file, kind } = item;
    const result = await pool.run({
      signal: context.signal,
      onStart: context.onStart,
      prepare: async () => {
        const { source, transfer } = await prepareSource(file, kind!);
        return { request: { source, settings }, transfer };
      },
    });
    return { ...result, name: outputName(file.name, result.format, suffix) };
  }, []);

  const finished = batch.items.filter((item) => item.result);
  const before = finished.reduce((sum, item) => sum + item.file.size, 0);
  const after = finished.reduce((sum, item) => sum + item.result!.blob.size, 0);

  return (
    <ImageBatchPanel
      batch={batch}
      verb="Compress"
      archiveName="compressed-images.zip"
      settingsKeyOf={settingsKeyOf}
      process={(item, context) => process(item, optionsFor(item), context)}
      settings={<CompressSettingsPanel value={options} onChange={setOptions} />}
      summaryOf={summaryOf}
      total={
        finished.length > 0 &&
        `${formatBytes(String(before))} → ${formatBytes(String(after))}` +
          (after < before ? `, ${Math.trunc((1 - after / before) * 100)}% smaller` : "")
      }
      itemSettings={(item) => {
        const own = optionsFor(item);
        const usesQuality = own.format !== "png" && !(own.lossless && own.format !== "jpeg" && own.format !== "keep");
        return (
          <div className="flex items-center gap-3">
            <NativeSelect
              size="sm"
              aria-label={`Format for ${item.file.name}`}
              value={own.format}
              onChange={(event) => override(item, { format: event.target.value as "keep" | OutputFormat })}
            >
              {FORMAT_OPTIONS.map(([value, label]) => (
                <NativeSelectOption key={value} value={value}>
                  {label}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {usesQuality && (
              <NumberInput
                label={`Quality for ${item.file.name}`}
                value={own.quality}
                min={1}
                max={100}
                className="h-9 w-14 text-right tabular-nums"
                onChange={(quality) => quality !== null && override(item, { quality })}
              />
            )}
          </div>
        );
      }}
    />
  );
}
