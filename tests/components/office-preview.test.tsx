import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import * as XLSX from "xlsx";
import { renderAsync } from "docx-preview";
import { init } from "pptx-preview";
import { DocxPreview, PreviewStatus, SheetPreview, SlidesPreview } from "@/components/office-preview";
import { deferred, setup } from "../helpers/components-render";

// docx-preview / pptx-preview lay out pages with canvas and font metrics that
// jsdom lacks; they are replaced by stubs that inject representative markup.
vi.mock("docx-preview", () => ({ renderAsync: vi.fn() }));
vi.mock("pptx-preview", () => ({ init: vi.fn() }));

const UNTRUSTED_LINKS = `
  <a href="https://example.test/ok">external</a>
  <a href="mailto:team@example.test">mail</a>
  <a href="#section-2">anchor</a>
  <a href="javascript:alert(1)">script</a>
  <a href="file:///etc/passwd">local file</a>
  <a href="relative/page.html">relative</a>`;

const fetchMock = vi.fn();
const bytes = (data: ArrayBuffer | Uint8Array | string, status = 200) =>
  new Response(data as BodyInit, { status });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

function workbook(sheets: Record<string, unknown[][]>): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
}

/** Each link's text → its surviving href / target / rel. */
function linkState(root: HTMLElement) {
  return Object.fromEntries(
    [...root.querySelectorAll("a")].map((a) => [
      a.textContent,
      { href: a.getAttribute("href"), target: a.getAttribute("target"), rel: a.getAttribute("rel") },
    ]),
  );
}
const SCRUBBED = {
  external: { href: "https://example.test/ok", target: "_blank", rel: "noopener noreferrer nofollow" },
  mail: { href: "mailto:team@example.test", target: "_blank", rel: "noopener noreferrer nofollow" },
  anchor: { href: "#section-2", target: null, rel: null },
  script: { href: null, target: null, rel: null },
  "local file": { href: null, target: null, rel: null },
  relative: { href: null, target: null, rel: null },
};

describe("<PreviewStatus>", () => {
  it("announces loading to screen readers", () => {
    setup(<PreviewStatus state="loading" />);
    expect(screen.getByText("Loading preview")).toHaveClass("sr-only");
  });

  it("shows a default or custom error", () => {
    const { rerender } = setup(<PreviewStatus state="error" />);
    expect(screen.getByText("Failed to load preview.")).toBeInTheDocument();
    rerender(<PreviewStatus state="error">Custom reason</PreviewStatus>);
    expect(screen.getByText("Custom reason")).toBeInTheDocument();
  });
});

describe("file loading (shared by every office preview)", () => {
  it("fetches the bytes once from the app's own endpoint, same-origin", async () => {
    fetchMock.mockResolvedValue(bytes("a,b\n1,2"));
    setup(<SheetPreview src="/api/files/f1" />);
    await screen.findByRole("table");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/files/f1", { signal: expect.any(AbortSignal), credentials: "same-origin" });
  });

  it("shows loading until the bytes arrive", async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValue(pending.promise);
    setup(<SheetPreview src="/api/files/f1" />);
    expect(screen.getByText("Loading preview")).toBeInTheDocument();
    pending.resolve(bytes("x"));
    await screen.findByRole("table");
  });

  it.each([
    ["an HTTP error", () => Promise.resolve(bytes("nope", 403))],
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("reports %s", async (_label, res) => {
    fetchMock.mockImplementation(res);
    setup(<DocxPreview src="/api/files/f1" />);
    expect(await screen.findByText("Failed to load preview.")).toBeInTheDocument();
    expect(renderAsync).not.toHaveBeenCalled();
  });

  it("aborts the request when unmounted and refetches for a new file", async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    const { rerender, unmount } = setup(<SheetPreview src="/api/files/f1" />);
    const first = fetchMock.mock.calls[0][1].signal as AbortSignal;
    rerender(<SheetPreview src="/api/files/f2" />);
    expect(first.aborted).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/files/f2", expect.anything());
    const second = fetchMock.mock.calls[1][1].signal as AbortSignal;
    unmount();
    expect(second.aborted).toBe(true);
  });
});

describe("<SheetPreview>", () => {
  it("renders a CSV as a numbered table without interpreting HTML", async () => {
    fetchMock.mockResolvedValue(bytes('Name,Amount\nAlice,10\n"<b>Bob</b>",20\n'));
    setup(<SheetPreview src="/api/files/f1" />);
    const table = await screen.findByRole("table");
    const rows = within(table).getAllByRole("row");
    expect(rows.map((r) => [...r.children].map((c) => c.textContent))).toEqual([
      ["1", "Name", "Amount"],
      ["2", "Alice", "10"],
      ["3", "<b>Bob</b>", "20"],
    ]);
    expect(table.querySelector("b")).toBeNull();
    expect(within(rows[0]).getByRole("rowheader", { name: "1" })).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });

  it("pads short rows to the widest row and keeps the full value as a tooltip", async () => {
    fetchMock.mockResolvedValue(bytes(workbook({ Data: [["a", "b", "c"], ["only one"]] })));
    setup(<SheetPreview src="/api/files/f1" />);
    const rows = within(await screen.findByRole("table")).getAllByRole("row");
    expect(rows[1].querySelectorAll("td")).toHaveLength(3);
    expect(rows[1].querySelector("td")).toHaveAttribute("title", "only one");
  });

  it("switches between sheets of a workbook", async () => {
    fetchMock.mockResolvedValue(bytes(workbook({ Q1: [["Revenue"], [100]], Q2: [["Costs"], [40]] })));
    const { user } = setup(<SheetPreview src="/api/files/f1" />);
    const tabs = await screen.findByRole("tablist", { name: "Sheets" });
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Q1", "Q2"]);
    expect(within(tabs).getByRole("tab", { name: "Q1" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("table")).toHaveTextContent("Revenue");

    await user.click(within(tabs).getByRole("tab", { name: "Q2" }));
    expect(within(tabs).getByRole("tab", { name: "Q2" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("table")).toHaveTextContent("Costs");
    expect(screen.getByRole("table")).not.toHaveTextContent("Revenue");
  });

  it("says when a sheet is empty", async () => {
    fetchMock.mockResolvedValue(bytes(workbook({ Blank: [], Full: [["x"]] })));
    setup(<SheetPreview src="/api/files/f1" />);
    expect(await screen.findByText("Sheet is empty")).toBeInTheDocument();
  });

  it("caps the preview at 1000 rows and 50 columns", async () => {
    const wide = Array.from({ length: 60 }, (_, c) => `c${c + 1}`);
    const rows = [wide, ...Array.from({ length: 1100 }, (_, r) => [`r${r + 2}`])];
    fetchMock.mockResolvedValue(bytes(workbook({ Big: rows })));
    setup(<SheetPreview src="/api/files/f1" />);
    const table = await screen.findByRole("table");
    const trs = within(table).getAllByRole("row");
    expect(trs).toHaveLength(1000);
    expect(trs[0].querySelectorAll("td")).toHaveLength(50);
    expect(trs[0]).toHaveTextContent("c50");
    expect(trs[0]).not.toHaveTextContent("c51");
    expect(screen.getByText("Showing the first 1000 rows and 50 columns. Download the file to see everything.")).toBeInTheDocument();
  }, 20_000); // 1000 jsdom rows x 51 cells: CPU-bound under a parallel run

  it("reports a file SheetJS cannot read", async () => {
    // A ZIP signature with a truncated, garbage body: SheetJS rejects it as a broken XLSX.
    fetchMock.mockResolvedValue(bytes(new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...Array(60).fill(0xff)])));
    setup(<SheetPreview src="/api/files/f1" />);
    expect(await screen.findByText("This spreadsheet could not be read.")).toBeInTheDocument();
  });
});

describe("<DocxPreview>", () => {
  it("renders the document into the frame with safe options and scrubs its links", async () => {
    const data = new Uint8Array([80, 75, 3, 4]).buffer;
    fetchMock.mockResolvedValue(bytes(data));
    vi.mocked(renderAsync).mockImplementation(async (_data, el) => {
      (el as HTMLElement).innerHTML = `<section class="docx"><p>Quarterly report</p>${UNTRUSTED_LINKS}</section>`;
      return undefined as never;
    });
    setup(<DocxPreview src="/api/files/d1" />);
    const text = await screen.findByText("Quarterly report");
    await waitFor(() => expect(text.parentElement!.querySelector("a[href^='javascript']")).toBeNull());

    expect(renderAsync).toHaveBeenCalledWith(expect.any(ArrayBuffer), expect.any(HTMLDivElement), undefined, {
      className: "docx",
      inWrapper: true,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      useBase64URL: true,
      renderComments: false,
    });
    expect(new Uint8Array(vi.mocked(renderAsync).mock.calls[0][0] as ArrayBuffer)).toEqual(new Uint8Array([80, 75, 3, 4]));
    expect(linkState(text.closest("section")!)).toEqual(SCRUBBED);
  });

  it("reports a document that cannot be rendered", async () => {
    fetchMock.mockResolvedValue(bytes("not a zip"));
    vi.mocked(renderAsync).mockRejectedValue(new Error("Corrupted zip"));
    setup(<DocxPreview src="/api/files/d1" />);
    expect(await screen.findByText("This document could not be rendered.")).toBeInTheDocument();
  });

  it("clears the rendered document on unmount", async () => {
    fetchMock.mockResolvedValue(bytes("x"));
    let host!: HTMLElement;
    vi.mocked(renderAsync).mockImplementation(async (_d, el) => {
      host = el as HTMLElement;
      host.innerHTML = "<p>Page 1</p>";
      return undefined as never;
    });
    const { unmount } = setup(<DocxPreview src="/api/files/d1" />);
    await screen.findByText("Page 1");
    unmount();
    expect(host.childElementCount).toBe(0);
  });
});

describe("<SlidesPreview>", () => {
  function stubPreviewer(markup: string, fail = false) {
    const previewer = {
      preview: vi.fn(async (_data: ArrayBuffer) => {
        if (fail) throw new Error("Bad pptx");
      }),
      destroy: vi.fn(),
    };
    vi.mocked(init).mockImplementation((el) => {
      (el as HTMLElement).innerHTML = markup;
      return previewer as never;
    });
    return previewer;
  }

  it("renders every slide as a 16:9 list and scrubs links", async () => {
    fetchMock.mockResolvedValue(bytes("pptx"));
    const previewer = stubPreviewer(`<div class="slide"><p>Slide one</p>${UNTRUSTED_LINKS}</div>`);
    setup(<SlidesPreview src="/api/files/s1" />);
    const slide = await screen.findByText("Slide one");
    await waitFor(() => expect(previewer.preview).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(linkState(slide.closest(".slide") as HTMLElement)).toEqual(SCRUBBED));

    // jsdom has no layout (clientWidth 0), so the 280px minimum applies.
    expect(init).toHaveBeenCalledWith(expect.any(HTMLDivElement), { width: 280, height: 158, mode: "list" });
  });

  it("reports a presentation that cannot be rendered", async () => {
    fetchMock.mockResolvedValue(bytes("pptx"));
    stubPreviewer("", true);
    setup(<SlidesPreview src="/api/files/s1" />);
    expect(await screen.findByText("This presentation could not be rendered.")).toBeInTheDocument();
  });

  it("destroys the previewer on unmount", async () => {
    fetchMock.mockResolvedValue(bytes("pptx"));
    const previewer = stubPreviewer("<p>Slide one</p>");
    const { unmount } = setup(<SlidesPreview src="/api/files/s1" />);
    await screen.findByText("Slide one");
    await waitFor(() => expect(previewer.preview).toHaveBeenCalled());
    unmount();
    expect(previewer.destroy).toHaveBeenCalledTimes(1);
  });
});
