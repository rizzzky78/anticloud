"use client";

import { archivePaths } from "@/lib/image-tools/formats";

export function saveBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  /** The browser reads the URL after this task; revoking at once cancels the download in Safari. */
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export interface ZipItem {
  relativeDir: string;
  name: string;
  /** Now, when missing. */
  lastModified?: Date;
  /** Called when the archive reaches this file; `null` leaves the file out. */
  read: () => Promise<Blob | Response | null>;
}

/**
 * Saves files as one ZIP built in the browser, read one after the other, and returns how many
 * were left out. Nothing is saved when that is all of them. Files are stored uncompressed.
 */
export async function saveItemsAsZip(items: ZipItem[], name: string): Promise<number> {
  const { downloadZip } = await import("client-zip");
  const paths = archivePaths(items);
  const now = new Date();
  let skipped = 0;
  async function* inputs() {
    for (const [i, item] of items.entries()) {
      const input = await item.read();
      const meta = { name: paths[i], lastModified: item.lastModified ?? now };
      if (!input) skipped += 1;
      else if (input instanceof Response) yield { ...meta, input };
      else yield { ...meta, input };
    }
  }
  const archive = await downloadZip(inputs()).blob();
  if (skipped < items.length) saveBlob(archive, name);
  return skipped;
}

export async function saveZip(files: { blob: Blob; name: string; relativeDir: string }[], name: string) {
  await saveItemsAsZip(files.map(({ blob, ...file }) => ({ ...file, read: async () => blob })), name);
}
