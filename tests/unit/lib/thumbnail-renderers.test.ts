import { describe, expect, it } from "vitest";
import {
  isBinaryText,
  rendererFor,
  svgIsSelfContained,
  textPageSvg,
  type RenderKind,
} from "@/lib/thumbnail-renderers";

describe("lib/thumbnail-renderers", () => {
  describe("rendererFor", () => {
    it.each<[string, string, RenderKind | null]>([
      ["image/png", "photo.png", "image"],
      ["image/heic", "photo.heic", "image"],
      /** A sniffed raster type wins over a misleading name. */
      ["image/jpeg", "notes.txt", "image"],
      ["image/svg+xml", "logo.svg", "svg"],
      ["application/pdf", "report.pdf", "pdf"],
      ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "a.docx", "office"],
      ["application/octet-stream", "legacy.doc", "office"],
      ["application/msword", "no-extension", "office"],
      ["application/octet-stream", "budget.xls", "office"],
      ["application/octet-stream", "deck.ppt", "office"],
      ["application/octet-stream", "letter.odt", "office"],
      ["text/rtf", "memo.rtf", "office"],
      ["text/csv", "data.csv", "office"],
      ["text/plain", "data.tsv", "office"],
      ["video/mp4", "clip.mp4", "video"],
      ["audio/mpeg", "song.mp3", "audio"],
      /** Browsers label TypeScript sources as MPEG transport streams. */
      ["video/mp2t", "index.ts", "text"],
      ["text/plain", "notes.txt", "text"],
      ["text/markdown", "README.md", "text"],
      ["text/html", "page.html", "text"],
      ["application/json", "data", "text"],
      ["application/octet-stream", "Dockerfile", "text"],
      ["application/zip", "bundle.zip", null],
      ["application/octet-stream", "setup.exe", null],
      ["font/woff2", "font.woff2", null],
      ["image/x-icon", "favicon.ico", null],
      ["", "", null],
    ])("%j %j → %j", (mime, name, kind) => {
      expect(rendererFor(mime, name)?.kind ?? null).toBe(kind);
    });

    it("carries the per-kind source cap", () => {
      const MB = 1024 * 1024;
      expect(rendererFor("image/png", "a.png")?.maxBytes).toBe(80 * MB);
      expect(rendererFor("image/svg+xml", "a.svg")?.maxBytes).toBe(5 * MB);
      expect(rendererFor("application/pdf", "a.pdf")?.maxBytes).toBe(200 * MB);
      expect(rendererFor("application/msword", "a.doc")?.maxBytes).toBe(100 * MB);
      expect(rendererFor("video/mp4", "a.mp4")?.maxBytes).toBe(Infinity);
      expect(rendererFor("text/plain", "a.txt")?.maxBytes).toBe(Infinity);
    });
  });

  describe("textPageSvg", () => {
    it("XML-escapes the source so markup appears literally", () => {
      const svg = textPageSvg(`<script>alert("x")</script> & 'y'`);
      expect(svg).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &apos;y&apos;");
      expect(svg).not.toContain("<script>");
      expect(svg.match(/<tspan/g)).toHaveLength(1);
    });

    it("keeps the first 40 lines of at most 80 columns, tabs as two spaces", () => {
      const text = Array.from({ length: 60 }, (_, i) => `${i}\t${"x".repeat(200)}`).join("\r\n");
      const svg = textPageSvg(text);
      const lines = [...svg.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((m) => m[1]);
      expect(lines).toHaveLength(40);
      expect(lines[0].startsWith("0  x")).toBe(true);
      expect(lines.every((l) => l.length <= 80)).toBe(true);
      expect(svg).not.toContain("\t");
    });

    it("drops control characters XML cannot carry", () => {
      expect(textPageSvg("a\u0001b\u001Fc")).toContain(">abc<");
    });
  });

  describe("isBinaryText", () => {
    it("accepts ordinary text and empty input", () => {
      expect(isBinaryText("const x = 1;\nconsole.log(x);\n")).toBe(false);
      expect(isBinaryText("")).toBe(false);
    });

    it("tolerates a stray replacement character under the 2 % threshold", () => {
      expect(isBinaryText(`${"a".repeat(99)}�`)).toBe(false);
    });

    it("rejects content with more than 2 % NUL or replacement characters", () => {
      expect(isBinaryText(`${"a".repeat(90)}${"\u0000".repeat(10)}`)).toBe(true);
      const decoded = new TextDecoder("utf-8").decode(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x00]));
      expect(isBinaryText(decoded)).toBe(true);
    });
  });

  describe("svgIsSelfContained", () => {
    it("accepts fragment and data: references", () => {
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
        `<defs><linearGradient id="g"/></defs><rect fill="url(#g)"/>` +
        `<use href="#g"/><use xlink:href='#g'/><image href="data:image/png;base64,AAAA"/></svg>`;
      expect(svgIsSelfContained(svg)).toBe(true);
    });

    it.each([
      `<svg><image href="https://evil.example/x.png"/></svg>`,
      `<svg><image xlink:href="file:///etc/passwd"/></svg>`,
      `<svg><use HREF = 'other.svg#a'/></svg>`,
      `<svg><image href="&#x68;ttp://evil.example/"/></svg>`,
      `<svg><rect style="fill:url(http://evil.example/p.svg#x)"/></svg>`,
      `<svg><style>@import "https://evil.example/a.css";</style></svg>`,
      `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg>&x;</svg>`,
    ])("rejects external loads: %s", (svg) => {
      expect(svgIsSelfContained(svg)).toBe(false);
    });
  });
});
