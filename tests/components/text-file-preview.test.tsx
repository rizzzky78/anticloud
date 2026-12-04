import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { TextFilePreview } from "@/components/text-file-preview";

function stubFetch(impl: () => Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("<TextFilePreview>", () => {
  it("fetches the file content and renders it", async () => {
    const fetchMock = stubFetch(async () => new Response("hello\nworld", { status: 200 }));
    const { container } = render(<TextFilePreview fileId="f1" />);
    expect(container.querySelector(".animate-spin")).not.toBeNull();
    const pre = await screen.findByText(/hello/);
    expect(pre.tagName).toBe("PRE");
    expect(pre.textContent).toBe("hello\nworld");
    expect(fetchMock).toHaveBeenCalledWith("/api/files/f1");
  });

  it("marks an empty file", async () => {
    stubFetch(async () => new Response("", { status: 200 }));
    render(<TextFilePreview fileId="f1" />);
    expect(await screen.findByText("File is empty")).toBeInTheDocument();
  });

  it("truncates content beyond 100 KB", async () => {
    const big = "x".repeat(100 * 1024 + 10);
    stubFetch(async () => new Response(big, { status: 200 }));
    render(<TextFilePreview fileId="f1" />);
    const pre = await screen.findByText(/file truncated for preview/);
    expect(pre.textContent).toBe("x".repeat(100 * 1024) + "\n\n...[file truncated for preview]...");
  });

  it("keeps content of exactly 100 KB whole", async () => {
    const exact = "y".repeat(100 * 1024);
    stubFetch(async () => new Response(exact, { status: 200 }));
    render(<TextFilePreview fileId="f1" />);
    const pre = await screen.findByText(/^y+$/);
    expect(pre.textContent).toHaveLength(100 * 1024);
  });

  it("shows an error for a non-OK response", async () => {
    stubFetch(async () => new Response("Forbidden", { status: 403 }));
    render(<TextFilePreview fileId="f1" />);
    expect(await screen.findByText("Failed to load text preview.")).toBeInTheDocument();
  });

  it("shows an error when the request fails", async () => {
    stubFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    render(<TextFilePreview fileId="f1" />);
    expect(await screen.findByText("Failed to load text preview.")).toBeInTheDocument();
  });
});
