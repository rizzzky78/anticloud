import { describe, expect, it } from "vitest";
import { isAlreadyCompressed } from "@/lib/compression";

describe("lib/compression isAlreadyCompressed", () => {
  it.each([
    "application/gzip",
    "application/x-gzip",
    "application/zip",
    "application/x-7z-compressed",
    "application/x-rar-compressed",
    "application/vnd.rar",
    "application/x-bzip2",
    "application/x-xz",
    "application/zstd",
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/avif",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "video/mp4",
    "video/x-matroska",
    "audio/mpeg",
    "audio/ogg",
    "APPLICATION/ZIP; foo=bar",
    " image/png ",
  ])("%j is already compressed", (mime) => {
    expect(isAlreadyCompressed(mime)).toBe(true);
  });

  it.each([
    "audio/wav",
    "audio/x-wav",
    "text/plain",
    "application/json",
    "application/pdf",
    "image/bmp",
    "image/tiff",
    "image/svg+xml",
    "application/octet-stream",
    "application/msword",
    "",
  ])("%j can still be compressed", (mime) => {
    expect(isAlreadyCompressed(mime)).toBe(false);
  });
});
