"use client";

import { useCallback, useEffect, useState } from "react";
import { CpuIcon, TabletSmartphoneIcon } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { ImageBatchPanel } from "@/components/image-tools/image-batch-panel";
import { ColorField, SelectField, SliderField, SwitchField } from "@/components/image-tools/setting-fields";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { FieldGroup } from "@/components/ui/field";
import { useClientValue } from "@/hooks/use-client-value";
import { useImageBatch, type BatchItem, type BatchResult, type ProcessContext } from "@/hooks/use-image-batch";
import { formatBytes } from "@/lib/format";
import { BACKGROUND_MODEL } from "@/lib/image-tools/background-model";
import type { BackgroundRequest, BackgroundResult, BackgroundSettings } from "@/lib/image-tools/background.worker";
import { ImageToolError, outputName } from "@/lib/image-tools/formats";
import { prepareSource } from "@/lib/image-tools/source";
import { createWorkerPool } from "@/lib/image-tools/worker-pool";

type Result = BackgroundResult & BatchResult;
type Item = BatchItem<Result>;

/**
 * One worker, kept while the page is open: starting the model takes seconds
 * and it holds about 2 GB. The time limit covers a graphics driver that hangs.
 */
const pool = createWorkerPool<BackgroundRequest, BackgroundResult, string>(
  () => new Worker(new URL("../../lib/image-tools/background.worker.ts", import.meta.url), { type: "module" }),
  { size: 1, keepAlive: true, idleTimeoutMs: 180_000 },
);

type Device = "webgpu" | "wasm" | "unsupported" | "checking";

/** iPhones and iPads (which call themselves Macs) end a tab long before this model fits. */
function isAppleMobile() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

interface Gpu {
  requestAdapter(): Promise<{ features: { has(name: string): boolean } } | null>;
}

/**
 * WebGPU needs a secure address, a Chromium browser (the only engine the model
 * runtime supports) and 16-bit shaders. A driver that never answers counts as none.
 */
async function detectDevice(): Promise<"webgpu" | "wasm"> {
  const { gpu } = navigator as Navigator & { gpu?: Gpu };
  if (!gpu || !/\b(Chrome|Chromium|Edg)\/\d/.test(navigator.userAgent)) return "wasm";
  try {
    const timeout = new Promise<null>((resolve) => setTimeout(resolve, 5_000, null));
    const adapter = await Promise.race([gpu.requestAdapter(), timeout]);
    return adapter?.features.has("shader-f16") ? "webgpu" : "wasm";
  } catch {
    return "wasm";
  }
}

export function BackgroundClient() {
  const unsupported = useClientValue(isAppleMobile, false);
  const batch = useImageBatch<Result>();
  const [device, setDevice] = useState<Device>("checking");
  const [settings, setSettings] = useState<BackgroundSettings>({
    background: null,
    softness: 50,
    refine: false,
    crop: false,
    format: "png",
  });
  const set = (change: Partial<BackgroundSettings>) => setSettings((prev) => ({ ...prev, ...change }));

  useEffect(() => {
    let active = true;
    void detectDevice().then((found) => {
      if (!active) return;
      setDevice(found);
      /** Affordable on a GPU; on the CPU the second pass is a choice. */
      if (found === "webgpu") setSettings((prev) => ({ ...prev, refine: true }));
    });
    return () => {
      active = false;
      pool.dispose();
    };
  }, []);

  const process = useCallback(
    async (item: Item, options: BackgroundSettings, context: ProcessContext, provider: "webgpu" | "wasm") => {
      const attempt = (chosen: "webgpu" | "wasm") =>
        pool.run({
          ...context,
          prepare: async () => {
            const { source, transfer } = await prepareSource(item.file, item.kind!);
            return { request: { id: item.id, source, settings: options, provider: chosen }, transfer };
          },
        });
      let result: BackgroundResult;
      try {
        result = await attempt(provider);
      } catch (error) {
        if (provider === "wasm" || context.signal.aborted || error instanceof ImageToolError) throw error;
        console.warn("Background removal on the GPU failed, using the CPU:", error);
        setDevice("wasm");
        result = await attempt("wasm");
      }
      return { ...result, name: outputName(item.file.name, options.format, "-no-background") };
    },
    [],
  );

  if (unsupported) {
    return (
      <EmptyState
        icon={<TabletSmartphoneIcon />}
        title="Not available on iPhone and iPad"
        description="Removing a background needs more memory than these browsers allow. Open this page on a computer or an Android device."
      />
    );
  }

  return (
    <div className="flex flex-col gap-6">
      {device === "wasm" && (
        <Alert>
          <CpuIcon />
          <AlertTitle>Running on the processor</AlertTitle>
          <AlertDescription>
            This browser or address gives no access to the graphics chip, so each image takes longer. An https address in
            Chrome or Edge is usually faster.
          </AlertDescription>
        </Alert>
      )}
      <ImageBatchPanel
        batch={batch}
        verb="Remove background from"
        archiveName="no-background.zip"
        settingsKeyOf={() => JSON.stringify(settings)}
        process={(item, context) => process(item, settings, context, device === "webgpu" ? "webgpu" : "wasm")}
        summaryOf={(item) =>
          `${item.result!.width}×${item.result!.height} · ${formatBytes(String(item.result!.blob.size))}`
        }
        settings={
          <FieldGroup className="gap-6">
            <SwitchField
              label="Fill the background"
              description="Off keeps it transparent."
              checked={settings.background !== null}
              onChange={(on) => set({ background: on ? "#ffffff" : null })}
            />
            {settings.background !== null && (
              <ColorField
                label="Background colour"
                value={settings.background}
                onChange={(background) => set({ background })}
              />
            )}
            <SliderField
              label="Edge softness"
              description="Lower is crisper. Higher keeps more fine hair and fur."
              value={settings.softness}
              min={0}
              max={100}
              onChange={(softness) => set({ softness })}
            />
            <SwitchField
              label="Refine edges"
              description="Looks at the subject a second time. Takes about twice as long."
              checked={settings.refine}
              onChange={(refine) => set({ refine })}
            />
            <SwitchField label="Crop to the subject" checked={settings.crop} onChange={(crop) => set({ crop })} />
            <SelectField
              label="File format"
              value={settings.format}
              options={[
                ["png", "PNG"],
                ["webp", "WebP (smaller)"],
              ]}
              onChange={(format) => set({ format })}
            />
            <p className="text-xs text-pretty text-muted-foreground">
              The first use downloads the model ({formatBytes(String(BACKGROUND_MODEL.bytes))}) and keeps it in this
              browser. After that, changing the colour, crop or softness of an image is quick.
            </p>
          </FieldGroup>
        }
      />
    </div>
  );
}
