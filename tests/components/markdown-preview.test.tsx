import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { MarkdownPreview } from "@/components/markdown-preview";
import { deferred, setup } from "../helpers/components-render";

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

async function renderMarkdown(text: string) {
  fetchMock.mockResolvedValue(new Response(text, { status: 200 }));
  const utils = setup(<MarkdownPreview src="/api/files/m1" />);
  await screen.findByRole("group", { name: "Markdown view" });
  return { ...utils, article: () => document.querySelector("article.markdown-preview") as HTMLElement };
}

describe("<MarkdownPreview>", () => {
  describe("loading", () => {
    it("fetches the file text same-origin and shows loading until it arrives", async () => {
      const pending = deferred<Response>();
      fetchMock.mockReturnValue(pending.promise);
      setup(<MarkdownPreview src="/api/files/m1" />);
      expect(screen.getByText("Loading preview")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledWith("/api/files/m1", { signal: expect.any(AbortSignal), credentials: "same-origin" });
      pending.resolve(new Response("# Hello"));
      expect(await screen.findByRole("heading", { level: 1, name: "Hello" })).toBeInTheDocument();
    });

    it.each([
      ["an HTTP error", () => Promise.resolve(new Response("nope", { status: 404 }))],
      ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    ])("reports %s", async (_label, res) => {
      fetchMock.mockImplementation(res);
      setup(<MarkdownPreview src="/api/files/m1" />);
      expect(await screen.findByText("Failed to load preview.")).toBeInTheDocument();
    });

    it("says when the file is empty", async () => {
      await renderMarkdown("  \n\n ");
      expect(screen.getByText("File is empty")).toBeInTheDocument();
    });
  });

  describe("rendering", () => {
    it("renders GitHub-flavoured Markdown", async () => {
      const { article } = await renderMarkdown(
        [
          "# Title",
          "",
          "Some **bold** and ~~gone~~ text.",
          "",
          "| Name | Qty |",
          "| ---- | --: |",
          "| Pens | 3 |",
          "",
          "- [x] done",
          "- [ ] todo",
        ].join("\n"),
      );
      expect(within(article()).getByRole("heading", { level: 1, name: "Title" })).toBeInTheDocument();
      expect(article().querySelector("strong")).toHaveTextContent("bold");
      expect(article().querySelector("del")).toHaveTextContent("gone");
      const table = within(article()).getByRole("table");
      expect(within(table).getAllByRole("columnheader").map((c) => c.textContent)).toEqual(["Name", "Qty"]);
      // Wide tables scroll inside their own wrapper.
      expect(table.parentElement).toHaveClass("overflow-x-auto");
      const boxes = within(article()).getAllByRole("checkbox");
      expect(boxes.map((b) => (b as HTMLInputElement).checked)).toEqual([true, false]);
    });

    it("highlights fenced code by its declared language only", async () => {
      const { article } = await renderMarkdown("```ts\nconst a: number = 1;\n```\n\n```\nplain text\n```");
      const [ts, plain] = [...article().querySelectorAll("pre code")];
      expect(ts).toHaveClass("hljs", "language-ts");
      expect(ts.querySelector(".hljs-keyword")).toHaveTextContent("const");
      expect(plain.querySelector("[class^='hljs-']")).toBeNull();
    });

    it("typesets inline and display math with KaTeX", async () => {
      const { article } = await renderMarkdown("Inline $a^2$ here.\n\n$$\n\\frac{1}{2}\n$$");
      expect(article().querySelectorAll(".katex")).toHaveLength(2);
      expect(article().querySelector(".katex-display")).not.toBeNull();
    });

    it("shows YAML frontmatter in a collapsed block instead of the body", async () => {
      const { article } = await renderMarkdown("---\ntitle: Plan\ntags: [a, b]\n---\n# Body");
      const details = article().querySelector("details")!;
      expect(details).not.toHaveAttribute("open");
      expect(within(details).getByText("Frontmatter")).toBeInTheDocument();
      expect(details.querySelector("pre")).toHaveTextContent("title: Plan tags: [a, b]");
      expect(article().querySelector("hr")).toBeNull();
      expect(within(article()).getByRole("heading", { name: "Body" })).toBeInTheDocument();
    });

    it("omits an empty frontmatter block", async () => {
      const { article } = await renderMarkdown("---\n\n---\n# Body");
      expect(article().querySelector("details")).toBeNull();
    });

    it("toggles to the raw source and back", async () => {
      const source = "# Title\n\n*emphasis*";
      const { user, article } = await renderMarkdown(source);
      const group = screen.getByRole("group", { name: "Markdown view" });
      expect(within(group).getByRole("radio", { name: "Preview" })).toHaveAttribute("aria-checked", "true");

      await user.click(within(group).getByRole("radio", { name: "Source" }));
      expect(article()).toBeNull();
      expect(document.querySelector("pre")!.textContent).toBe(source);

      // Clicking the active item does not deselect it.
      await user.click(within(group).getByRole("radio", { name: "Source" }));
      expect(within(group).getByRole("radio", { name: "Source" })).toHaveAttribute("aria-checked", "true");

      await user.click(within(group).getByRole("radio", { name: "Preview" }));
      expect(within(article()).getByRole("heading", { name: "Title" })).toBeInTheDocument();
    });
  });

  describe("untrusted content", () => {
    it("strips scripts, event handlers and inline styles from raw HTML", async () => {
      const { article } = await renderMarkdown(
        [
          '<script>window.__pwned = true</script>',
          '<img src="https://example.test/x.png" onerror="window.__pwned = true" alt="pic">',
          '<p style="position:fixed" onclick="window.__pwned = true">styled</p>',
          '<iframe src="https://evil.test"></iframe>',
          "<kbd>Ctrl</kbd>",
        ].join("\n\n"),
      );
      const html = article().innerHTML;
      expect(article().querySelector("script, iframe")).toBeNull();
      expect(html).not.toMatch(/onerror|onclick|style=/);
      expect(article().querySelector("kbd")).toHaveTextContent("Ctrl");
      expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
    });

    it("opens web and mail links in an isolated new tab", async () => {
      const { article } = await renderMarkdown("[site](https://example.test) [mail](mailto:a@example.test)");
      for (const name of ["site", "mail"]) {
        const link = within(article()).getByRole("link", { name });
        expect(link).toHaveAttribute("target", "_blank");
        expect(link).toHaveAttribute("rel", "noopener noreferrer nofollow");
      }
    });

    it("renders unsafe and relative links as plain text", async () => {
      const { article } = await renderMarkdown("[js](javascript:alert(1)) [rel](./other.md) [data](data:text/html,hi)");
      expect(within(article()).queryAllByRole("link")).toEqual([]);
      for (const text of ["js", "rel", "data"]) {
        expect(within(article()).getByText(text).tagName).toBe("SPAN");
      }
    });

    it("prefixes heading ids and scrolls in-document anchors to them", async () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      const { user, article } = await renderMarkdown("[Jump](#getting-started)\n\n## Getting started");
      const heading = within(article()).getByRole("heading", { name: "Getting started" });
      expect(heading).toHaveAttribute("id", "user-content-getting-started");

      const link = within(article()).getByRole("link", { name: "Jump" });
      expect(link).toHaveAttribute("href", "#getting-started");
      expect(link).not.toHaveAttribute("target");
      await user.click(link);
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
      expect(scrollIntoView.mock.contexts[0]).toBe(heading);
      expect(window.location.hash).toBe("");
    });

    it("links footnotes to their prefixed targets", async () => {
      const scrollIntoView = vi.fn();
      Element.prototype.scrollIntoView = scrollIntoView;
      const { user, article } = await renderMarkdown("Claim[^1].\n\n[^1]: Source.");
      const ref = within(article()).getByRole("link", { name: "1" });
      await user.click(ref);
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect((scrollIntoView.mock.contexts[0] as Element).id).toMatch(/^user-content-fn-1$/);
    });

    it("loads only http(s) and data images, with a placeholder otherwise", async () => {
      const { article } = await renderMarkdown(
        "![web](https://example.test/a.png) ![inline](data:image/png;base64,iVBORw0KGgo=) ![local](file:///etc/x.png) ![](ftp://x.test/y.png)",
      );
      const imgs = [...article().querySelectorAll("img")];
      expect(imgs.map((i) => i.getAttribute("alt"))).toEqual(["web", "inline"]);
      expect(imgs.every((i) => i.getAttribute("loading") === "lazy")).toBe(true);
      expect(within(article()).getByText("local")).toBeInTheDocument();
      expect(within(article()).getByText("Image unavailable")).toBeInTheDocument();
    });

    it("swaps a broken image for its placeholder", async () => {
      const { article } = await renderMarkdown("![diagram](https://example.test/missing.png)");
      fireEvent.error(article().querySelector("img")!);
      await waitFor(() => expect(article().querySelector("img")).toBeNull());
      expect(within(article()).getByText("diagram")).toBeInTheDocument();
    });
  });
});
