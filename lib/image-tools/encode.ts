/** Worker-only: pixels to a compressed file. */
import encodeJpeg from "@jsquash/jpeg/encode";
import encodeWebp from "@jsquash/webp/encode";
import type { OutputFormat } from "@/lib/image-tools/formats";
import { KIND_MIME } from "@/lib/image-tools/formats";

export type Effort = "fast" | "balanced" | "smallest";

export interface EncodeSettings {
  format: OutputFormat;
  /** 1–100; ignored by PNG and by lossless output. */
  quality: number;
  /** WebP and AVIF. */
  lossless: boolean;
  /** PNG palette size, or `null` to keep every colour. */
  pngColors: number | null;
  /** WebP: slower chroma conversion without bleeding on saturated edges. */
  sharpYuv: boolean;
  effort: Effort;
}

const WEBP_METHOD: Record<Effort, number> = { fast: 2, balanced: 4, smallest: 6 };
const AVIF_SPEED: Record<Effort, number> = { fast: 9, balanced: 7, smallest: 4 };
const PNG_LEVEL: Record<Effort, number> = { fast: 1, balanced: 2, smallest: 4 };

/**
 * The single-threaded builds of AVIF and OxiPNG are imported directly. The
 * packages' own entry points also pull in threaded builds, which need
 * cross-origin isolation this app does not have.
 */
let avif: Promise<import("@jsquash/avif/codec/enc/avif_enc.js").AVIFModule> | undefined;
let oxipng: Promise<typeof import("@jsquash/oxipng/codec/pkg/squoosh_oxipng.js")> | undefined;

const loadAvif = () =>
  (avif ??= import("@jsquash/avif/codec/enc/avif_enc.js").then(({ default: create }) =>
    create({ noInitialRun: true }),
  ));

const loadOxipng = () =>
  (oxipng ??= import("@jsquash/oxipng/codec/pkg/squoosh_oxipng.js").then(async (codec) => {
    await codec.default();
    return codec;
  }));

async function encodeAvif(image: ImageData, { quality, lossless, effort }: EncodeSettings) {
  const codec = await loadAvif();
  const { defaultOptions } = await import("@jsquash/avif/meta");
  const output = codec.encode(new Uint8Array(image.data.buffer), image.width, image.height, {
    ...defaultOptions,
    quality: lossless ? 100 : quality,
    /** 3 = YUV 4:4:4, which lossless needs. */
    subsample: lossless ? 3 : defaultOptions.subsample,
    lossless,
    speed: AVIF_SPEED[effort],
  } as Parameters<typeof codec.encode>[3]);
  if (!output) throw new Error("AVIF encoding failed");
  return output;
}

async function encodePng(image: ImageData, { pngColors, effort }: EncodeSettings) {
  const codec = await loadOxipng();
  if (pngColors === null) {
    return codec.optimise_raw(image.data, image.width, image.height, PNG_LEVEL[effort], false, true);
  }
  const { default: UPNG } = await import("upng-js");
  const palette = UPNG.encode([image.data.buffer as ArrayBuffer], image.width, image.height, pngColors);
  return codec.optimise(new Uint8Array(palette), PNG_LEVEL[effort], false, true);
}

export async function encodeImage(image: ImageData, settings: EncodeSettings): Promise<Blob> {
  const { format, quality, lossless, sharpYuv, effort } = settings;
  let output: BlobPart;
  switch (format) {
    case "jpeg": {
      const trellis = effort === "smallest";
      output = await encodeJpeg(image, {
        quality,
        progressive: effort !== "fast",
        trellis_multipass: trellis,
        trellis_opt_zero: trellis,
        trellis_opt_table: trellis,
      });
      break;
    }
    case "webp":
      output = await encodeWebp(image, {
        quality: lossless ? 75 : quality,
        lossless: lossless ? 1 : 0,
        method: WEBP_METHOD[effort],
        use_sharp_yuv: sharpYuv && !lossless ? 1 : 0,
      });
      break;
    case "avif":
      output = (await encodeAvif(image, settings)) as Uint8Array<ArrayBuffer>;
      break;
    case "png":
      output = (await encodePng(image, settings)) as Uint8Array<ArrayBuffer>;
      break;
  }
  return new Blob([output], { type: KIND_MIME[format] });
}
