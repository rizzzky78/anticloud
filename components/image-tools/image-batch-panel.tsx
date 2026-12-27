"use client";

import { useState } from "react";
import { FileArchiveIcon, Loader2Icon, PlayIcon, SquareIcon, Trash2Icon } from "lucide-react";
import { ImageBatchRow } from "@/components/image-tools/image-batch-row";
import { ImageCompareDialog } from "@/components/image-tools/image-compare-dialog";
import { ImageDropZone } from "@/components/image-tools/image-drop-zone";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  isBusy,
  type BatchItem,
  type BatchResult,
  type ProcessContext,
  type useImageBatch,
} from "@/hooks/use-image-batch";

interface ImageBatchPanelProps<R extends BatchResult> {
  batch: ReturnType<typeof useImageBatch<R>>;
  /** Button label: "Compress" → "Compress 3 images". */
  verb: string;
  archiveName: string;
  settings: React.ReactNode;
  /** Identifies the settings an item would be processed with now. */
  settingsKeyOf: (item: BatchItem<R>) => string;
  process: (item: BatchItem<R>, context: ProcessContext) => Promise<R>;
  summaryOf: (item: BatchItem<R>) => React.ReactNode;
  itemSettings?: (item: BatchItem<R>) => React.ReactNode;
  total?: React.ReactNode;
}

/** The layout both image tools share: drop zone, actions, image list and settings. */
export function ImageBatchPanel<R extends BatchResult>({
  batch,
  verb,
  archiveName,
  settings,
  settingsKeyOf,
  process,
  summaryOf,
  itemSettings,
  total,
}: ImageBatchPanelProps<R>) {
  const { items } = batch;
  const [compareId, setCompareId] = useState<string | null>(null);

  const isOutdated = (item: BatchItem<R>) => !!item.result && item.settingsKey !== settingsKeyOf(item);
  const pending = items.filter(
    (item) => item.kind && !isBusy(item) && (item.status !== "done" || isOutdated(item)),
  );
  const busy = items.filter(isBusy).length;
  const finished = items.filter((item) => item.result && !isBusy(item));
  const run = (targets: BatchItem<R>[]) =>
    void batch.run(targets.map((item) => ({ item, settingsKey: settingsKeyOf(item) })), process);

  return (
    <div className="grid items-start gap-6 @4xl/main:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="flex min-w-0 flex-col gap-4">
        <ImageDropZone onFiles={batch.add} compact={items.length > 0} />

        {items.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              {busy > 0 ? (
                <Button variant="outline" onClick={batch.cancelAll}>
                  <SquareIcon className="size-4" /> Stop
                </Button>
              ) : (
                <Button disabled={pending.length === 0} onClick={() => run(pending)}>
                  <PlayIcon className="size-4" />
                  {pending.length > 0 ? `${verb} ${pending.length} image${pending.length === 1 ? "" : "s"}` : "Nothing left to do"}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={finished.length === 0 || batch.zipping}
                onClick={() => void batch.downloadAll(finished, archiveName)}
              >
                {batch.zipping ? <Loader2Icon className="size-4 animate-spin" /> : <FileArchiveIcon className="size-4" />}
                Download ZIP{finished.length > 0 && ` (${finished.length})`}
              </Button>
              <Button variant="ghost" onClick={batch.clear}>
                <Trash2Icon className="size-4" /> Clear
              </Button>
              <p className="ml-auto text-sm text-muted-foreground tabular-nums" aria-live="polite">
                {busy > 0 ? `${busy} left` : total}
              </p>
            </div>

            <ScrollArea className="max-h-[min(36rem,65dvh)] rounded-xl border bg-card">
            <ul className="divide-y">
              {items.map((item) => (
                <ImageBatchRow
                  key={item.id}
                  item={item}
                  outdated={isOutdated(item)}
                  summary={item.result && summaryOf(item)}
                  onRun={() => run([item])}
                  onCancel={() => batch.cancel(item.id)}
                  onRemove={() => batch.remove(item.id)}
                  onDownload={() => batch.download(item)}
                  onCompare={() => setCompareId(item.id)}
                >
                  {item.kind && !isBusy(item) && itemSettings?.(item)}
                </ImageBatchRow>
              ))}
            </ul>
            </ScrollArea>
          </>
        )}
      </div>

      <Card className="@4xl/main:sticky @4xl/main:top-20">
        <CardHeader>
          <CardTitle className="text-base">Settings</CardTitle>
        </CardHeader>
        <CardContent>{settings}</CardContent>
      </Card>

      <ImageCompareDialog item={items.find(({ id }) => id === compareId) ?? null} onClose={() => setCompareId(null)} />
    </div>
  );
}
