import { describe, expect, it } from "vitest";
import { mimeForExtension, resolveUploadMime, sniffMime } from "@/lib/file-sniff";
import { AppError } from "@/lib/result";

const bytes = (...b: number[]) => Buffer.from(b);
const latin = (s: string) => Buffer.from(s, "latin1");

const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10);
const GIF87 = latin("GIF87a\x01\x00");
const GIF89 = latin("GIF89a\x01\x00");
const WEBP = Buffer.concat([latin("RIFF"), bytes(0x24, 0, 0, 0), latin("WEBPVP8 ")]);
const AVIF = Buffer.concat([bytes(0, 0, 0, 0x1c), latin("ftypavif"), bytes(0, 0, 0, 0), latin("mif1miaf")]);
const AVIF_COMPAT = Buffer.concat([bytes(0, 0, 0, 0x20), latin("ftypmif1"), bytes(0, 0, 0, 0), latin("mif1avismiaf")]);
const BMP = latin("BM\x00\x00");
const ICO = bytes(0x00, 0x00, 0x01, 0x00, 0x01, 0x00);
const PDF = latin("%PDF-1.7\n");
const PDF_LATE = Buffer.concat([Buffer.alloc(1000, 0x20), latin("%PDF-1.4")]);
const PDF_TOO_LATE = Buffer.concat([Buffer.alloc(1020, 0x20), latin("%PDF-1.4")]);
const HTML = latin("<!doctype html><script>alert(1)</script>");
const MP4 = Buffer.concat([bytes(0, 0, 0, 0x18), latin("ftypmp42"), bytes(0, 0, 0, 0), latin("isommp42")]);

describe("lib/file-sniff", () => {
  describe("sniffMime", () => {
    it.each([
      ["png", PNG, "image/png"],
      ["jpeg", JPEG, "image/jpeg"],
      ["gif87a", GIF87, "image/gif"],
      ["gif89a", GIF89, "image/gif"],
      ["webp", WEBP, "image/webp"],
      ["avif major brand", AVIF, "image/avif"],
      ["avif compatible brand (avis)", AVIF_COMPAT, "image/avif"],
      ["bmp", BMP, "image/bmp"],
      ["ico", ICO, "image/x-icon"],
      ["pdf at offset 0", PDF, "application/pdf"],
      ["pdf header within the first 1024 bytes", PDF_LATE, "application/pdf"],
    ])("detects %s", (_label, head, mime) => {
      expect(sniffMime(head)).toBe(mime);
    });

    it.each([
      ["empty buffer", Buffer.alloc(0)],
      ["html", HTML],
      ["mp4 (ISO-BMFF without avif brand)", MP4],
      ["truncated png signature", PNG.subarray(0, 7)],
      ["jpeg missing third byte", bytes(0xff, 0xd8)],
      ["RIFF that is not WEBP (wav)", Buffer.concat([latin("RIFF"), bytes(0, 0, 0, 0), latin("WAVE")])],
      ["pdf header past byte 1024", PDF_TOO_LATE],
      ["GIF88a", latin("GIF88a")],
    ])("returns null for %s", (_label, head) => {
      expect(sniffMime(head)).toBeNull();
    });
  });

  describe("mimeForExtension", () => {
    it.each([
      ["photo.png", "image/png"],
      ["photo.PNG", "image/png"],
      ["a.jpg", "image/jpeg"],
      ["a.JpEg", "image/jpeg"],
      ["a.gif", "image/gif"],
      ["a.webp", "image/webp"],
      ["a.avif", "image/avif"],
      ["a.bmp", "image/bmp"],
      ["favicon.ico", "image/x-icon"],
      ["doc.final.pdf", "application/pdf"],
    ])("maps %s to %s", (name, mime) => {
      expect(mimeForExtension(name)).toBe(mime);
    });

    it.each([
      ["noext"],
      [".png"], // dotfile: no extension
      ["trailing."],
      ["image.svg"],
      ["page.html"],
      ["video.mp4"],
      ["png"],
      [""],
      ["archive.png.exe"],
    ])("returns null for %j", (name) => {
      expect(mimeForExtension(name)).toBeNull();
    });
  });

  describe("resolveUploadMime", () => {
    it("keeps a correct inline type", () => {
      expect(resolveUploadMime("image/png", PNG)).toBe("image/png");
    });

    it("corrects a mislabelled inline type to the type the bytes prove", () => {
      expect(resolveUploadMime("image/png", JPEG)).toBe("image/jpeg");
      expect(resolveUploadMime("image/jpeg", PDF)).toBe("application/pdf");
    });

    it("upgrades a generic octet-stream to the sniffed type", () => {
      expect(resolveUploadMime("application/octet-stream", GIF89)).toBe("image/gif");
    });

    it("keeps octet-stream when nothing matches", () => {
      expect(resolveUploadMime("application/octet-stream", HTML)).toBe("application/octet-stream");
    });

    it.each([
      ["image/png", HTML],
      ["application/pdf", latin("hello world")],
      ["image/x-icon", Buffer.alloc(0)],
    ])("rejects declared %s whose bytes do not match with BAD_REQUEST", (declared, head) => {
      let thrown: unknown;
      try {
        resolveUploadMime(declared, head);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AppError);
      expect(thrown).toMatchObject({
        code: "BAD_REQUEST",
        status: 400,
        message: "The file's content does not match its type",
      });
    });

    it.each([
      ["text/html", PNG],
      ["image/svg+xml", PNG],
      ["video/mp4", MP4],
      ["text/plain", Buffer.alloc(0)],
    ])("passes through non-inline declared type %s untouched", (declared, head) => {
      expect(resolveUploadMime(declared, head)).toBe(declared);
    });

    it("is exact about the declared type (parameters are not inline types)", () => {
      expect(resolveUploadMime("image/png; charset=binary", HTML)).toBe("image/png; charset=binary");
    });
  });
});
