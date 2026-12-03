import { describe, expect, it } from "vitest";
import { supportsThumbnail } from "@/lib/thumbnails";

const MAX_THUMB_SOURCE = 80 * 1024 * 1024;

describe("lib/thumbnails supportsThumbnail", () => {
  it.each([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "image/avif",
    "image/tiff",
    "image/bmp",
    "image/heic",
    "image/heif",
    "IMAGE/PNG; x=y",
  ])("thumbnails raster type %j", (mime) => {
    expect(supportsThumbnail(mime, 1024)).toBe(true);
  });

  it.each(["image/svg+xml", "image/x-icon", "video/mp4", "application/pdf", "text/plain", ""])(
    "skips %j",
    (mime) => {
      expect(supportsThumbnail(mime, 1024)).toBe(false);
    },
  );

  it.each([
    [0, true],
    [MAX_THUMB_SOURCE, true],
    [MAX_THUMB_SOURCE + 1, false],
    [BigInt(MAX_THUMB_SOURCE), true],
    [BigInt(MAX_THUMB_SOURCE) + BigInt(1), false],
    [BigInt(10) ** BigInt(15), false],
  ])("size %s → %s (80 MiB memory guard, number or bigint)", (size, expected) => {
    expect(supportsThumbnail("image/png", size)).toBe(expected);
  });
});
