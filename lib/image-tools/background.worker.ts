import * as ort from "onnxruntime-web/webgpu";
import { BACKGROUND_MODEL } from "@/lib/image-tools/background-model";
import { createCanvas, decodeImage, makeBefore, makeThumbnail } from "@/lib/image-tools/decode";
import { encodeImage } from "@/lib/image-tools/encode";
import { ImageToolError } from "@/lib/image-tools/formats";
import { agrees, subjectBox, toAlpha, toPixels, worthRefining, type Box } from "@/lib/image-tools/mask";
import { loadModel } from "@/lib/image-tools/model-store";
import type { ImageSource } from "@/lib/image-tools/source";
import { serveJobs } from "@/lib/image-tools/worker-host";

export interface BackgroundSettings {
  /** `null` keeps the background transparent. */
  background: string | null;
  softness: number;
  /** A second pass on the subject for finer edges; doubles the time. */
  refine: boolean;
  crop: boolean;
  format: "png" | "webp";
}

export interface BackgroundRequest {
  /** Same id = same image: a change of colour or crop reuses the mask found before. */
  id: string;
  source: ImageSource;
  settings: BackgroundSettings;
  provider: "webgpu" | "wasm";
}

export interface BackgroundResult {
  blob: Blob;
  thumbnail: Blob;
  before: Blob | null;
  width: number;
  height: number;
}

/** Without cross-origin isolation there is no shared memory, so one thread is all there is. */
ort.env.wasm.numThreads = 1;
/** It otherwise logs dozens of harmless optimiser warnings as console errors. */
ort.env.logLevel = "error";

const SIDE = BACKGROUND_MODEL.inputSize;

interface Masks {
  whole: Float32Array;
  /** `undefined`: not tried yet. */
  detail?: { box: Box; logits: Float32Array } | null;
}

/** 1–2 MB per image, against seconds to find a mask again. The oldest go first. */
const masks = new Map<string, Masks>();
const MAX_MASKS = 100;

let session: Promise<ort.InferenceSession> | undefined;

function loadSession(provider: "webgpu" | "wasm", progress: (text: string) => void) {
  session ??= (async () => {
    progress("Loading the model");
    const model = await loadModel((percent) => progress(`Downloading the model, ${percent}%`));
    progress("Starting the model");
    return ort.InferenceSession.create(model, { executionProviders: [provider], graphOptimizationLevel: "all" });
  })();
  /** A failed download may be tried again by the next image. */
  session.catch(() => (session = undefined));
  return session;
}

/** Run the model on a region of the image, squeezed into its square input. */
async function infer(model: ort.InferenceSession, bitmap: ImageBitmap, box: Box): Promise<Float32Array> {
  const region = toPixels(box, bitmap.width, bitmap.height);
  const { context } = createCanvas(SIDE, SIDE);
  /** Transparent sources are judged on white rather than on black. */
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, SIDE, SIDE);
  context.drawImage(bitmap, region.x, region.y, region.width, region.height, 0, 0, SIDE, SIDE);
  const { data } = context.getImageData(0, 0, SIDE, SIDE);

  const { mean, std } = BACKGROUND_MODEL;
  const pixels = SIDE * SIDE;
  const input = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i++) {
    for (let channel = 0; channel < 3; channel++) {
      input[channel * pixels + i] = (data[i * 4 + channel] / 255 - mean[channel]) / std[channel];
    }
  }

  const tensor = new ort.Tensor("float32", input, [1, 3, SIDE, SIDE]);
  const outputs = await model.run({ [model.inputNames[0]]: tensor });
  const output = outputs[model.outputNames[0]];
  const logits = Float32Array.from((await output.getData()) as Float32Array);
  tensor.dispose();
  for (const value of Object.values(outputs)) value.dispose();
  if (logits.length !== pixels) throw new Error(`Unexpected model output: ${output.dims}`);
  return logits;
}

function maskCanvas(alpha: Uint8ClampedArray): OffscreenCanvas {
  const { canvas, context } = createCanvas(SIDE, SIDE);
  const image = context.createImageData(SIDE, SIDE);
  for (let i = 0; i < alpha.length; i++) image.data[i * 4 + 3] = alpha[i];
  context.putImageData(image, 0, 0);
  return canvas;
}

/** A region of the image at full resolution, with everything outside the mask cleared. */
function cutOut(bitmap: ImageBitmap, box: Box, alpha: Uint8ClampedArray) {
  const region = toPixels(box, bitmap.width, bitmap.height);
  const { canvas, context } = createCanvas(region.width, region.height);
  context.drawImage(bitmap, -region.x, -region.y);
  context.globalCompositeOperation = "destination-in";
  context.drawImage(maskCanvas(alpha), 0, 0, region.width, region.height);
  context.globalCompositeOperation = "source-over";
  return { canvas, context, region };
}

const WHOLE: Box = { left: 0, top: 0, right: 1, bottom: 1 };

serveJobs<BackgroundRequest, BackgroundResult, string>(async ({ id, source, settings, provider }, progress) => {
  const bitmap = await decodeImage(source);
  try {
    let found = masks.get(id);
    if (!found) {
      const model = await loadSession(provider, progress);
      progress("Finding the subject");
      found = { whole: await infer(model, bitmap, WHOLE) };
      masks.set(id, found);
      if (masks.size > MAX_MASKS) masks.delete(masks.keys().next().value!);
    }

    /** Judged at the model's own softness, so the setting never changes what counts as the subject. */
    const plain = toAlpha(found.whole, 50);
    const subject = subjectBox(plain, SIDE, 128, 0);
    if (!subject) throw new ImageToolError("No clear subject was found in this image.");

    if (settings.refine && found.detail === undefined) {
      const box = subjectBox(plain, SIDE, 26, 0.06) ?? WHOLE;
      found.detail = null;
      if (worthRefining(box)) {
        const model = await loadSession(provider, progress);
        progress("Refining the edges");
        const logits = await infer(model, bitmap, box);
        if (agrees(plain, toAlpha(logits, 50), box)) found.detail = { box, logits };
      }
    }

    progress("Saving");
    let { canvas, context } = cutOut(bitmap, WHOLE, toAlpha(found.whole, settings.softness));
    if (settings.refine && found.detail) {
      const detail = cutOut(bitmap, found.detail.box, toAlpha(found.detail.logits, settings.softness));
      const { x, y, width, height } = detail.region;
      context.clearRect(x, y, width, height);
      context.drawImage(detail.canvas, x, y);
    }

    let before = await makeBefore(source, bitmap);
    if (settings.crop) {
      const region = toPixels(subjectBox(plain, SIDE, 26, 0.01) ?? WHOLE, bitmap.width, bitmap.height);
      const cropped = createCanvas(region.width, region.height);
      /** The comparison needs the source cut the same way. */
      cropped.context.drawImage(bitmap, -region.x, -region.y);
      before = await cropped.canvas.convertToBlob({ type: "image/png" });
      cropped.context.clearRect(0, 0, region.width, region.height);
      cropped.context.drawImage(canvas, -region.x, -region.y);
      ({ canvas, context } = cropped);
    }
    if (settings.background) {
      context.globalCompositeOperation = "destination-over";
      context.fillStyle = settings.background;
      context.fillRect(0, 0, canvas.width, canvas.height);
    }

    /** Safari's canvas cannot write WebP, so that goes through the codec. */
    const blob =
      settings.format === "png"
        ? await canvas.convertToBlob({ type: "image/png" })
        : await encodeImage(context.getImageData(0, 0, canvas.width, canvas.height), {
            format: "webp",
            quality: 90,
            lossless: false,
            pngColors: null,
            sharpYuv: false,
            effort: "balanced",
          });
    return { blob, thumbnail: await makeThumbnail(canvas), before, width: canvas.width, height: canvas.height };
  } finally {
    bitmap.close();
  }
});
