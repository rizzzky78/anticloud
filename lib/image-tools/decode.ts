/** Worker-only: any supported file to an upright sRGB bitmap. */
import {
  ImageToolError,
  isAnimated,
  KIND_MIME,
  MAX_PIXELS,
  MAX_SIDE,
} from "@/lib/image-tools/formats";
import type { ImageSource } from "@/lib/image-tools/source";

function assertPixels(width: number, height: number) {
  if (!(width > 0 && height > 0)) throw new ImageToolError("This image is damaged.");
  if (width * height > MAX_PIXELS) {
    throw new ImageToolError(`This image is larger than ${MAX_PIXELS / 1e6} megapixels.`);
  }
}

/** Loaded on first use: most batches hold no HEIC file. libheif applies the rotation itself. */
async function decodeHeic(bytes: Uint8Array): Promise<ImageBitmap> {
  const { default: createLibHeif } = await import("libheif-js/libheif-wasm/libheif-bundle.mjs");
  const images = new (createLibHeif().HeifDecoder)().decode(bytes);
  try {
    const image = images.find((candidate) => candidate.is_primary()) ?? images[0];
    if (!image) throw new ImageToolError("This HEIC image could not be read.");
    const width = image.get_width();
    const height = image.get_height();
    assertPixels(width, height);
    const pixels = await new Promise<ImageData | null>((resolve) =>
      image.display(new ImageData(width, height), resolve),
    );
    if (!pixels) throw new ImageToolError("This HEIC image could not be read.");
    return await createImageBitmap(pixels);
  } finally {
    for (const image of images) image.free();
  }
}

/**
 * The largest page of a TIFF, which skips embedded thumbnails.
 * ponytail: the TIFF orientation tag is ignored; scanners and editors store
 * pixels upright. Rotate here if a file ever comes out sideways.
 */
async function decodeTiff(bytes: Uint8Array): Promise<ImageBitmap> {
  const { default: UTIF } = await import("utif2");
  const buffer = bytes.buffer as ArrayBuffer;
  let page: ReturnType<typeof UTIF.decode>[number] | undefined;
  let pixels: Uint8Array;
  try {
    const side = (ifd: NonNullable<typeof page>, tag: string) => Number((ifd[tag] as number[] | undefined)?.[0] ?? 0);
    const area = (ifd: NonNullable<typeof page>) => side(ifd, "t256") * side(ifd, "t257");
    page = UTIF.decode(buffer).sort((a, b) => area(b) - area(a))[0];
    if (!page) throw new Error("No page");
    assertPixels(side(page, "t256"), side(page, "t257"));
    UTIF.decodeImage(buffer, page);
    pixels = UTIF.toRGBA8(page);
  } catch (error) {
    if (error instanceof ImageToolError) throw error;
    throw new ImageToolError("This TIFF image could not be read.");
  }
  return createImageBitmap(new ImageData(new Uint8ClampedArray(pixels), page.width, page.height));
}

export async function decodeImage({ file, kind, bitmap }: ImageSource): Promise<ImageBitmap> {
  if (bitmap) {
    assertPixels(bitmap.width, bitmap.height);
    return bitmap;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (isAnimated(bytes, kind)) {
    throw new ImageToolError("Animated images are not supported: only one frame would be kept.");
  }
  if (kind === "heic") return decodeHeic(bytes);
  if (kind === "tiff") return decodeTiff(bytes);
  let decoded: ImageBitmap;
  try {
    /** The type comes from the bytes: a wrong extension would otherwise mislabel it. */
    decoded = await createImageBitmap(new Blob([bytes], { type: KIND_MIME[kind] }), {
      imageOrientation: "from-image",
    });
  } catch {
    throw new ImageToolError("This image is damaged, or this browser cannot open it.");
  }
  assertPixels(decoded.width, decoded.height);
  return decoded;
}

export function createCanvas(width: number, height: number) {
  if (width > MAX_SIDE || height > MAX_SIDE) {
    throw new ImageToolError(`The result would be over ${MAX_SIDE} pixels on one side. Choose a smaller size.`);
  }
  const canvas = new OffscreenCanvas(width, height);
  /** Pixels are read back for encoding, so keep the canvas in main memory. */
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Canvas is unavailable");
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  return { canvas, context };
}

/** Longest side of the row thumbnail, and of the stand-in for a source the page cannot show. */
const THUMBNAIL_SIDE = 96;
const BEFORE_SIDE = 1600;

async function shrink(image: ImageBitmap | OffscreenCanvas, side: number, type: string): Promise<Blob> {
  const scale = Math.min(1, side / Math.max(image.width, image.height));
  const { canvas, context } = createCanvas(
    Math.max(1, Math.round(image.width * scale)),
    Math.max(1, Math.round(image.height * scale)),
  );
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type });
}

export const makeThumbnail = (image: ImageBitmap | OffscreenCanvas) => shrink(image, THUMBNAIL_SIDE, "image/png");

/** The "before" picture for kinds `<img>` cannot show in every browser; otherwise the file itself is used. */
export async function makeBefore(source: ImageSource, bitmap: ImageBitmap): Promise<Blob | null> {
  return source.kind === "heic" || source.kind === "tiff" ? shrink(bitmap, BEFORE_SIDE, "image/png") : null;
}
