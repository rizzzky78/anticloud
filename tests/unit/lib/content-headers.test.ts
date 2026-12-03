import { describe, expect, it } from "vitest";
import { isTextLike, safeContentHeaders } from "@/lib/content-headers";

const SANDBOX = "sandbox; default-src 'none'";

describe("lib/content-headers", () => {
  describe("isTextLike", () => {
    it.each([
      ["text/plain", true],
      ["text/html", true],
      ["TEXT/CSV; charset=utf-8", true],
      ["application/json", true],
      ["application/xml", true],
      ["application/javascript", true],
      ["application/x-sh", true],
      ["application/x-yaml", true],
      ["application/yaml", true],
      ["application/toml", true],
      ["application/sql", true],
      [" Application/JSON ", true],
      ["application/pdf", false],
      ["image/svg+xml", false],
      ["application/octet-stream", false],
      ["application/jsonx", false],
      ["", false],
    ])("%j → %s", (mime, expected) => {
      expect(isTextLike(mime)).toBe(expected);
    });
  });

  describe("safeContentHeaders", () => {
    it.each([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/avif",
      "image/bmp",
      "image/x-icon",
      "video/mp4",
      "video/webm",
      "audio/mpeg",
      "audio/wav",
    ])("serves %s inline under its own type and a sandbox CSP", (mime) => {
      expect(safeContentHeaders(mime, "f.bin")).toEqual({
        "X-Content-Type-Options": "nosniff",
        "Content-Type": mime,
        "Content-Disposition": `inline; filename="f.bin"; filename*=UTF-8''f.bin`,
        "Content-Security-Policy": SANDBOX,
      });
    });

    it("normalizes the type (lowercase, parameters dropped)", () => {
      const h = safeContentHeaders("IMAGE/PNG; foo=bar", "a.png");
      expect(h["Content-Type"]).toBe("image/png");
    });

    it("serves PDF inline without a CSP (Chrome's viewer breaks under sandbox)", () => {
      expect(safeContentHeaders("application/pdf", "doc.pdf")).toEqual({
        "X-Content-Type-Options": "nosniff",
        "Content-Type": "application/pdf",
        "Content-Disposition": `inline; filename="doc.pdf"; filename*=UTF-8''doc.pdf`,
      });
    });

    it("always downloads SVG with a script-free CSP", () => {
      expect(safeContentHeaders("image/svg+xml", "logo.svg")).toEqual({
        "X-Content-Type-Options": "nosniff",
        "Content-Type": "image/svg+xml",
        "Content-Disposition": `attachment; filename="logo.svg"; filename*=UTF-8''logo.svg`,
        "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      });
    });

    it.each(["text/html", "text/plain", "application/javascript", "application/json", "text/xml; charset=latin1"])(
      "renders text-like %s inline but only as text/plain",
      (mime) => {
        const h = safeContentHeaders(mime, "x.txt");
        expect(h["Content-Type"]).toBe("text/plain; charset=utf-8");
        expect(h["Content-Disposition"]).toMatch(/^inline;/);
        expect(h["Content-Security-Policy"]).toBe(SANDBOX);
        expect(h["X-Content-Type-Options"]).toBe("nosniff");
      },
    );

    it.each(["application/octet-stream", "application/zip", "application/x-msdownload", "image/tiff", "", "garbage"])(
      "forces unknown type %j to download as octet-stream",
      (mime) => {
        expect(safeContentHeaders(mime, "a.bin")).toEqual({
          "X-Content-Type-Options": "nosniff",
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="a.bin"; filename*=UTF-8''a.bin`,
          "Content-Security-Policy": SANDBOX,
        });
      },
    );

    it.each(["image/png", "application/pdf", "text/html", "image/svg+xml"])(
      "forceDownload overrides %s to an octet-stream attachment",
      (mime) => {
        expect(safeContentHeaders(mime, "f", { forceDownload: true })).toEqual({
          "X-Content-Type-Options": "nosniff",
          "Content-Type": "application/octet-stream",
          "Content-Disposition": `attachment; filename="f"; filename*=UTF-8''f`,
          "Content-Security-Policy": SANDBOX,
        });
      },
    );

    it("forceDownload: false behaves like the default", () => {
      expect(safeContentHeaders("image/png", "a.png", { forceDownload: false })).toEqual(
        safeContentHeaders("image/png", "a.png"),
      );
    });

    describe("Content-Disposition filename encoding", () => {
      it.each([
        ["plain.txt", `filename="plain.txt"; filename*=UTF-8''plain.txt`],
        ["with space.txt", `filename="with space.txt"; filename*=UTF-8''with%20space.txt`],
        ['quo"te.txt', `filename="quo_te.txt"; filename*=UTF-8''quo%22te.txt`],
        ["back\\slash.txt", `filename="back_slash.txt"; filename*=UTF-8''back%5Cslash.txt`],
        ["résumé.pdf", `filename="r_sum_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf`],
        ["日本.txt", `filename="__.txt"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.txt`],
        ["line\r\nbreak.txt", `filename="line__break.txt"; filename*=UTF-8''line%0D%0Abreak.txt`],
        ["semi;colon.txt", `filename="semi;colon.txt"; filename*=UTF-8''semi%3Bcolon.txt`],
        ["", `filename=""; filename*=UTF-8''`],
      ])("encodes %j", (name, expected) => {
        expect(safeContentHeaders("application/zip", name)["Content-Disposition"]).toBe(`attachment; ${expected}`);
      });

      it("never lets a header injection through the ASCII fallback", () => {
        const value = safeContentHeaders("text/plain", 'evil"\r\nSet-Cookie: a=b')["Content-Disposition"];
        expect(value).not.toMatch(/[\r\n]/);
        expect(value.split('"').length).toBe(3);
      });
    });
  });
});
