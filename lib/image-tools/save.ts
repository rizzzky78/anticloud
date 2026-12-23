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

/** Images are already compressed, so the archive stores them as they are. */
export async function saveZip(files: { blob: Blob; name: string; relativeDir: string }[], name: string) {
  const { downloadZip } = await import("client-zip");
  const paths = archivePaths(files);
  const lastModified = new Date();
  const archive = downloadZip(files.map(({ blob }, i) => ({ name: paths[i], input: blob, lastModified })));
  saveBlob(await archive.blob(), name);
}
