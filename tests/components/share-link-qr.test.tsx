import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { ShareLinkQrDialog, nativeShare, useCopy } from "@/components/share-link-qr";
import { setup, stubClipboard } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  // @ts-expect-error test cleanup
  delete navigator.share;
});

const URL_ = "http://localhost:3105/s/tok123";

describe("<ShareLinkQrDialog>", () => {
  it("is closed without a url", () => {
    setup(<ShareLinkQrDialog url={null} title="Report" onOpenChange={vi.fn()} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders a real QR code image for the url and a PNG download named after the title", async () => {
    setup(<ShareLinkQrDialog url={URL_} title="Q3 report / final" onOpenChange={vi.fn()} />);
    expect(screen.getByRole("dialog", { name: "Scan to open" })).toHaveTextContent(URL_);
    const img = await screen.findByRole("img", { name: "QR code for Q3 report / final" });
    expect(img.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    const link = screen.getByRole("link", { name: /PNG/ });
    expect(link).toHaveAttribute("download", "Q3_report_final-qr.png");
    expect(link.getAttribute("href")).toBe(img.getAttribute("src"));
  });

  it("copies the url", async () => {
    const { user } = setup(<ShareLinkQrDialog url={URL_} title="T" onOpenChange={vi.fn()} />);
    const writeText = stubClipboard();
    await user.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith(URL_);
  });

  it("toasts when the clipboard is unavailable", async () => {
    const { user } = setup(<ShareLinkQrDialog url={URL_} title="T" onOpenChange={vi.fn()} />);
    stubClipboard().mockRejectedValue(new Error("denied"));
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard"));
  });

  it("offers the native share sheet only when supported", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { value: share, configurable: true });
    const { user } = setup(<ShareLinkQrDialog url={URL_} title="T" onOpenChange={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Share" }));
    expect(share).toHaveBeenCalledWith({ title: "T", url: URL_ });
  });

  it("has no share button without navigator.share", () => {
    setup(<ShareLinkQrDialog url={URL_} title="T" onOpenChange={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
  });

  it("falls back to a default download name for a symbol-only title", async () => {
    setup(<ShareLinkQrDialog url={URL_} title="" onOpenChange={vi.fn()} />);
    await screen.findByRole("img");
    expect(screen.getByRole("link", { name: /PNG/ })).toHaveAttribute("download", "share-link-qr.png");
  });
});

describe("useCopy", () => {
  it("marks the copied key and clears it after a moment", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      stubClipboard();
      const { result } = renderHook(() => useCopy());
      let isCopied: boolean | undefined;
      await act(async () => {
        isCopied = await result.current[1]("k", "text");
      });
      expect(isCopied).toBe(true);
      expect(result.current[0]).toBe("k");
      act(() => vi.advanceTimersByTime(1600));
      expect(result.current[0]).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("nativeShare", () => {
  it("ignores a dismissed share sheet but reports real failures", async () => {
    const abort = Object.assign(new Error("x"), { name: "AbortError" });
    Object.defineProperty(navigator, "share", { value: vi.fn().mockRejectedValue(abort), configurable: true });
    await nativeShare(URL_, "T");
    expect(toast.error).not.toHaveBeenCalled();
    Object.defineProperty(navigator, "share", { value: vi.fn().mockRejectedValue(new Error("nope")), configurable: true });
    await nativeShare(URL_, "T");
    expect(toast.error).toHaveBeenCalledWith("Could not share the link");
  });
});
