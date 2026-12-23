import { createCanvas, decodeImage, makeBefore, makeThumbnail } from "@/lib/image-tools/decode";
import { encodeImage, type EncodeSettings } from "@/lib/image-tools/encode";
import {
  encodeToTarget,
  fitSize,
  resolveFormat,
  type OutputFormat,
  type ResizeSettings,
} from "@/lib/image-tools/formats";
import type { ImageSource } from "@/lib/image-tools/source";
import { serveJobs } from "@/lib/image-tools/worker-host";

export interface CompressSettings extends Omit<EncodeSettings, "format"> {
  format: "keep" | OutputFormat;
  resize: ResizeSettings;
  /** Applies to JPEG and lossy WebP and AVIF. */
  targetBytes: number | null;
  /** Behind transparent pixels when the output is JPEG. */
  fill: string;
  /** Return the source when re-encoding it in the same format and size does not help. */
  keepSmaller: boolean;
}

export interface CompressRequest {
  source: ImageSource;
  settings: CompressSettings;
}

export interface CompressResult {
  blob: Blob;
  thumbnail: Blob;
  before: Blob | null;
  format: OutputFormat;
  width: number;
  height: number;
  /** The source file was returned untouched, metadata included. */
  keptOriginal: boolean;
  /** Set when a target size was asked for. */
  target: { quality: number; fits: boolean } | null;
}

function hasTransparency({ data }: ImageData): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return true;
  return false;
}

serveJobs<CompressRequest, CompressResult>(async ({ source, settings }) => {
  const bitmap = await decodeImage(source);
  try {
    const { width, height } = fitSize(bitmap.width, bitmap.height, settings.resize);
    const { canvas, context } = createCanvas(width, height);
    context.drawImage(bitmap, 0, 0, width, height);

    let pixels = context.getImageData(0, 0, width, height);
    const transparent = hasTransparency(pixels);
    const format = resolveFormat(settings.format, source.kind, () => transparent);
    if (format === "jpeg" && transparent) {
      context.globalCompositeOperation = "destination-over";
      context.fillStyle = settings.fill;
      context.fillRect(0, 0, width, height);
      pixels = context.getImageData(0, 0, width, height);
    }

    const encode = (quality: number) => encodeImage(pixels, { ...settings, format, quality });
    const lossy = format === "jpeg" || (format !== "png" && !settings.lossless);
    let blob: Blob;
    let target: CompressResult["target"] = null;
    if (lossy && settings.targetBytes) {
      const { output, ...outcome } = await encodeToTarget(encode, settings.quality, settings.targetBytes);
      blob = output;
      target = outcome;
    } else {
      blob = await encode(settings.quality);
    }

    const unchanged = format === source.kind && width === bitmap.width && height === bitmap.height;
    const keptOriginal = settings.keepSmaller && unchanged && blob.size >= source.file.size;
    return {
      blob: keptOriginal ? source.file.slice(0, source.file.size, blob.type) : blob,
      thumbnail: await makeThumbnail(canvas),
      before: await makeBefore(source, bitmap),
      format,
      width,
      height,
      keptOriginal,
      target:
        keptOriginal && target && settings.targetBytes
          ? { ...target, fits: source.file.size <= settings.targetBytes }
          : target,
    };
  } finally {
    bitmap.close();
  }
});
