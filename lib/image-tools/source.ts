"use client";

import { ImageToolError, SNIFF_BYTES, sniffImageKind, type ImageKind } from "@/lib/image-tools/formats";

/** A picked image on its way to a worker. */
export interface ImageSource {
  file: File;
  kind: ImageKind;
  /** Set for SVG only, which browsers cannot decode inside a worker. */
  bitmap?: ImageBitmap;
}

export async function identifyImage(file: File): Promise<ImageKind> {
  const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
  const kind = sniffImageKind(head);
  if (!kind) throw new ImageToolError("This file is not a supported image.");
  return kind;
}

/** Pixel size of an SVG: its own width and height, else its viewBox. */
function svgSize(svg: Element): { width: number; height: number } {
  const box = (svg.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  const [boxWidth, boxHeight] = box.length === 4 && box[2] > 0 && box[3] > 0 ? [box[2], box[3]] : [300, 150];
  /** Percentages and units other than px mean "as large as the viewBox". */
  const pixels = (value: string | null) => (value && /^\s*[\d.]+(px)?\s*$/.test(value) ? parseFloat(value) : 0);
  const width = pixels(svg.getAttribute("width"));
  const height = pixels(svg.getAttribute("height"));
  if (width && height) return { width, height };
  if (width) return { width, height: (width * boxHeight) / boxWidth };
  if (height) return { width: (height * boxWidth) / boxHeight, height };
  return { width: boxWidth, height: boxHeight };
}

/**
 * Draw an SVG on the page. Through `<img>`, so scripts and external references
 * inside it never run or load. Firefox draws nothing without an explicit size.
 */
async function rasterizeSvg(file: File): Promise<ImageBitmap> {
  const document = new DOMParser().parseFromString(await file.text(), "image/svg+xml");
  const svg = document.documentElement;
  if (svg.nodeName.toLowerCase() !== "svg") throw new ImageToolError("This SVG is damaged.");
  const size = svgSize(svg);
  const width = Math.max(1, Math.round(size.width));
  const height = Math.max(1, Math.round(size.height));
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  const url = URL.createObjectURL(
    new Blob([new XMLSerializer().serializeToString(document)], { type: "image/svg+xml" }),
  );
  try {
    const image = new Image(width, height);
    image.src = url;
    await image.decode();
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext("2d")!.drawImage(image, 0, 0, width, height);
    return canvas.transferToImageBitmap();
  } catch {
    throw new ImageToolError("This SVG could not be drawn.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Everything a worker needs to decode the file, plus what to transfer to it. */
export async function prepareSource(
  file: File,
  kind: ImageKind,
): Promise<{ source: ImageSource; transfer?: Transferable[] }> {
  if (kind !== "svg") return { source: { file, kind } };
  const bitmap = await rasterizeSvg(file);
  return { source: { file, kind, bitmap }, transfer: [bitmap] };
}
