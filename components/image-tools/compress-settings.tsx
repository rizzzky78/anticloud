"use client";

import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  ColorField,
  NumberInput,
  SelectField,
  SliderField,
  SwitchField,
} from "@/components/image-tools/setting-fields";
import type { CompressSettings } from "@/lib/image-tools/compress.worker";
import { FORMAT_LABEL, MAX_SIDE, type OutputFormat } from "@/lib/image-tools/formats";

/** The batch settings: what the worker needs, plus the file name suffix. */
export interface CompressOptions extends CompressSettings {
  suffix: string;
}

export const DEFAULT_COMPRESS_OPTIONS: CompressOptions = {
  format: "keep",
  quality: 75,
  lossless: false,
  pngColors: null,
  sharpYuv: false,
  effort: "balanced",
  resize: { mode: "none", maxWidth: null, maxHeight: null, longest: 1920, percent: 50 },
  targetBytes: null,
  fill: "#ffffff",
  keepSmaller: true,
  suffix: "",
};

export const FORMAT_OPTIONS = [
  ["keep", "Keep original"],
  ...(Object.entries(FORMAT_LABEL) as [OutputFormat, string][]),
] as const satisfies readonly (readonly ["keep" | OutputFormat, string])[];

interface CompressSettingsPanelProps {
  value: CompressOptions;
  onChange: (value: CompressOptions) => void;
}

export function CompressSettingsPanel({ value, onChange }: CompressSettingsPanelProps) {
  const set = (change: Partial<CompressOptions>) => onChange({ ...value, ...change });
  const setResize = (change: Partial<CompressOptions["resize"]>) => set({ resize: { ...value.resize, ...change } });
  const { format, resize } = value;
  /** With "Keep original" any format may come out, so every setting can matter. */
  const may = (...formats: OutputFormat[]) => format === "keep" || formats.includes(format);
  const lossy = may("jpeg") || (may("webp", "avif") && !value.lossless);

  return (
    <FieldGroup className="gap-6">
      <SelectField
        label="Output format"
        description={
          format === "keep"
            ? "HEIC, TIFF, GIF, BMP, ICO and SVG become JPEG, or PNG when they have transparency."
            : undefined
        }
        value={format}
        options={FORMAT_OPTIONS}
        onChange={(next) => set({ format: next })}
      />

      {lossy && (
        <SliderField
          label="Quality"
          description={format === "keep" ? "For JPEG, WebP and AVIF. PNG has its own setting below." : undefined}
          value={value.quality}
          min={1}
          max={100}
          onChange={(quality) => set({ quality })}
        />
      )}

      {may("webp", "avif") && (
        <SwitchField
          label="Lossless WebP and AVIF"
          description="Keeps every pixel. Photos become much larger."
          checked={value.lossless}
          onChange={(lossless) => set({ lossless })}
        />
      )}

      {may("webp") && !value.lossless && (
        <SwitchField
          label="Sharper colours in WebP"
          description="Less bleeding around saturated edges. Slower."
          checked={value.sharpYuv}
          onChange={(sharpYuv) => set({ sharpYuv })}
        />
      )}

      {may("png") && (
        <>
          <SwitchField
            label="Reduce PNG colours"
            description="Much smaller PNG files. Gradients and photos may show bands."
            checked={value.pngColors !== null}
            onChange={(on) => set({ pngColors: on ? 256 : null })}
          />
          {value.pngColors !== null && (
            <SliderField
              label="PNG colours"
              value={value.pngColors}
              min={2}
              max={256}
              onChange={(pngColors) => set({ pngColors })}
            />
          )}
        </>
      )}

      {lossy && (
        <Field>
          <FieldLabel htmlFor="target-size">Maximum file size (KB)</FieldLabel>
          <NumberInput
            id="target-size"
            value={value.targetBytes === null ? null : value.targetBytes / 1024}
            min={1}
            max={1024 * 1024}
            placeholder="No limit"
            onChange={(kilobytes) => set({ targetBytes: kilobytes === null ? null : kilobytes * 1024 })}
          />
          <p className="text-sm text-muted-foreground">
            Lowers the quality, never above your setting, until each image fits. Not for PNG or lossless output.
          </p>
        </Field>
      )}

      <SelectField
        label="Resize"
        description={resize.mode === "none" ? undefined : "Keeps proportions and never enlarges."}
        value={resize.mode}
        options={[
          ["none", "Keep dimensions"],
          ["longest", "Longest side"],
          ["fit", "Maximum width and height"],
          ["percent", "Percentage"],
        ]}
        onChange={(mode) => setResize({ mode })}
      />
      {resize.mode === "longest" && (
        <Field>
          <FieldLabel htmlFor="longest-side">Longest side (px)</FieldLabel>
          <NumberInput
            id="longest-side"
            value={resize.longest}
            min={1}
            max={MAX_SIDE}
            onChange={(longest) => longest !== null && setResize({ longest })}
          />
        </Field>
      )}
      {resize.mode === "fit" && (
        <div className="grid grid-cols-2 gap-4">
          <Field>
            <FieldLabel htmlFor="max-width">Width (px)</FieldLabel>
            <NumberInput
              id="max-width"
              value={resize.maxWidth}
              min={1}
              max={MAX_SIDE}
              placeholder="Any"
              onChange={(maxWidth) => setResize({ maxWidth })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="max-height">Height (px)</FieldLabel>
            <NumberInput
              id="max-height"
              value={resize.maxHeight}
              min={1}
              max={MAX_SIDE}
              placeholder="Any"
              onChange={(maxHeight) => setResize({ maxHeight })}
            />
          </Field>
        </div>
      )}
      {resize.mode === "percent" && (
        <SliderField
          label="Percentage"
          value={resize.percent}
          min={1}
          max={100}
          onChange={(percent) => setResize({ percent })}
        />
      )}

      <SelectField
        label="Effort"
        value={value.effort}
        options={[
          ["fast", "Faster"],
          ["balanced", "Balanced"],
          ["smallest", "Smallest files (slow)"],
        ]}
        onChange={(effort) => set({ effort })}
      />

      {may("jpeg") && (
        <ColorField label="Fill transparency in JPEG" value={value.fill} onChange={(fill) => set({ fill })} />
      )}

      <Field>
        <FieldLabel htmlFor="name-suffix">Add to file names</FieldLabel>
        <Input
          id="name-suffix"
          maxLength={64}
          placeholder="-compressed"
          value={value.suffix}
          onChange={(event) => set({ suffix: event.target.value })}
        />
      </Field>

      <SwitchField
        label="Keep the original if it is smaller"
        description="Only when format and dimensions stay the same."
        checked={value.keepSmaller}
        onChange={(keepSmaller) => set({ keepSmaller })}
      />

      <p className="text-xs text-pretty text-muted-foreground">
        Metadata such as location and camera details is removed, and colours are converted to sRGB. An original that is
        kept is not changed, so it still has its metadata.
      </p>
    </FieldGroup>
  );
}
