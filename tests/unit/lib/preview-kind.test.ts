import { describe, expect, it } from "vitest";
import { PREVIEW_MAX_BYTES, fileExtension, previewKindFor, type FilePreviewKind } from "@/lib/preview-kind";

const MB = 1024 * 1024;

describe("lib/preview-kind", () => {
  describe("fileExtension", () => {
    it.each([
      ["report.PDF", "pdf"],
      ["archive.tar.gz", "gz"],
      ["folder/sub/notes.md", "md"],
      ["C:\\Users\\me\\data.CSV", "csv"],
      // Extension-less names match on the whole (lower-cased) name.
      ["Dockerfile", "dockerfile"],
      ["Makefile", "makefile"],
      // A leading dot is a hidden file, not an extension.
      [".gitignore", "gitignore"],
      ["", ""],
    ])("fileExtension(%j) → %j", (name, expected) => {
      expect(fileExtension(name)).toBe(expected);
    });
  });

  describe("previewKindFor", () => {
    it.each<[string, string, FilePreviewKind | null]>([
      // Images: only types the browser decodes safely via <img>.
      ["image/png", "a.png", "image"],
      ["image/jpeg", "a.jpg", "image"],
      ["image/avif", "a.avif", "image"],
      ["image/svg+xml", "logo.svg", "image"],
      ["image/x-icon", "favicon.ico", "image"],
      ["image/tiff", "scan.tiff", null],
      ["image/heic", "photo.heic", null],
      // Media and PDF need a matching stored MIME type.
      ["video/mp4", "clip.mp4", "video"],
      ["audio/mpeg", "song.mp3", "audio"],
      ["application/pdf", "doc.pdf", "pdf"],
      ["application/octet-stream", "doc.pdf", null],
      ["application/octet-stream", "clip.mp4", null],
      // Office and text formats are parsed in the page: the extension is enough.
      ["application/octet-stream", "letter.docx", "docx"],
      ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "noext", "docx"],
      ["application/octet-stream", "budget.xlsx", "sheet"],
      ["application/vnd.oasis.opendocument.spreadsheet", "sheet", "sheet"],
      ["application/octet-stream", "deck.pptx", "slides"],
      ["application/octet-stream", "README.md", "markdown"],
      ["text/x-markdown", "notes", "markdown"],
      ["application/octet-stream", "main.go", "text"],
      ["application/octet-stream", "Dockerfile", "text"],
      ["application/json", "data", "text"],
      ["text/plain", "notes", "text"],
      ["text/html", "page.html", "text"],
      // Parsed formats win over misleading browser labels.
      ["video/mp2t", "index.ts", "text"],
      ["text/csv", "rows.csv", "sheet"],
      ["text/plain", "rows.tsv", "sheet"],
      // MIME parameters and case are ignored.
      ["Text/Plain; charset=utf-8", "notes", "text"],
      ["IMAGE/PNG", "A.PNG", "image"],
      // Archives are read in the page; Office files are ZIPs too, but keep their own viewer.
      ["application/zip", "bundle.zip", "archive"],
      ["application/octet-stream", "backup.tar.gz", "archive"],
      ["application/gzip", "backup", "archive"],
      ["application/zip", "letter.docx", "docx"],
      // Nothing can render these.
      ["application/vnd.rar", "bundle.rar", null],
      ["application/x-msdownload", "setup.exe", null],
      ["application/octet-stream", "blob", null],
    ])("previewKindFor(%j, %j) → %j", (mime, name, expected) => {
      expect(previewKindFor(mime, name)).toBe(expected);
    });
  });

  describe("PREVIEW_MAX_BYTES", () => {
    it("streams media and PDF without a size cap", () => {
      for (const kind of ["image", "video", "audio", "pdf"] as const) {
        expect(PREVIEW_MAX_BYTES[kind]).toBe(Infinity);
      }
    });

    it("caps formats parsed in the page", () => {
      expect(PREVIEW_MAX_BYTES).toMatchObject({
        text: 5 * MB,
        markdown: 5 * MB,
        docx: 30 * MB,
        sheet: 20 * MB,
        slides: 50 * MB,
      });
    });

    it("defines a limit for every preview kind", () => {
      const kinds: FilePreviewKind[] = ["image", "video", "audio", "pdf", "text", "markdown", "docx", "sheet", "slides", "archive"];
      for (const kind of kinds) expect(PREVIEW_MAX_BYTES[kind]).toBeGreaterThan(0);
    });
  });
});
