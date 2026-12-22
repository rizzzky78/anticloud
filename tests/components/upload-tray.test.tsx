import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { UploadTray } from "@/components/upload-tray";
import {
  MAX_PARALLEL_UPLOADS,
  cancelAllUploads,
  clearInactiveUploads,
  enqueueUploads,
  useUploads,
} from "@/lib/upload-queue";
import { getScanStatus } from "@/actions/scan-status";
import { ok, setup } from "../helpers/components-render";
import { FakeXhr } from "../helpers/components-xhr";
import { routerMock } from "../helpers/next-runtime";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/scan-status", () => ({ getScanStatus: vi.fn() }));

const USER_ID = "user-1";
const STORAGE_KEY = `anticloud:uploads:${USER_ID}`;
const opts = { visibility: "PRIVATE" as const, password: "", expiresAt: null };
const file = (name: string, content = "hello", type = "text/plain") => new File([content], name, { type });

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => {
  cancelAllUploads();
  clearInactiveUploads();
  useUploads.setState({ userId: null, tasks: [], completed: 0 });
  vi.unstubAllGlobals();
});

function renderTray() {
  return setup(<UploadTray userId={USER_ID} />);
}

function enqueue(...names: string[]) {
  act(() => enqueueUploads(names.map((n) => ({ file: file(n), folderPath: "/docs" })), opts));
}

function row(name: string) {
  return screen.getByTitle(`/docs/${name}`).closest("li") as HTMLElement;
}

describe("upload queue + <UploadTray>", () => {
  it("reads 'Uploaded · waiting for virus scan' while the server scan is pending", () => {
    renderTray();
    enqueue("a.pdf", "b.pdf");
    FakeXhr.instances[0].respond(201, { id: "f1", scanStatus: "PENDING" });
    FakeXhr.instances[1].respond(201, { id: "f2", scanStatus: null });
    expect(within(row("a.pdf")).getByText("Uploaded · waiting for virus scan")).toBeInTheDocument();
    expect(within(row("b.pdf")).getByText("Uploaded to /docs")).toBeInTheDocument();
  });

  it("follows the scan live until its verdict", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(getScanStatus)
        .mockResolvedValueOnce(ok({ scanStatus: "PENDING" as const, phase: "scanning" as const }))
        .mockResolvedValueOnce(ok({ scanStatus: "CLEAN" as const, phase: null }));
      renderTray();
      enqueue("a.pdf");
      FakeXhr.instances[0].respond(201, { id: "f1", scanStatus: "PENDING" });

      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(getScanStatus).toHaveBeenCalledWith({ fileId: "f1" });
      expect(within(row("a.pdf")).getByText("Uploaded · scanning for viruses")).toBeInTheDocument();

      await act(() => vi.advanceTimersByTimeAsync(3000));
      expect(within(row("a.pdf")).getByText("Uploaded to /docs · no threats found")).toBeInTheDocument();
      expect(useUploads.getState().completed).toBe(2);

      await act(() => vi.advanceTimersByTimeAsync(10_000));
      expect(getScanStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uploads in parallel up to the limit and starts the next as a slot frees", () => {
    renderTray();
    enqueue("a.pdf", "b.png", "c.mp4", "d.zip");
    expect(FakeXhr.instances).toHaveLength(MAX_PARALLEL_UPLOADS);
    expect(within(row("d.zip")).getByText("Waiting…")).toBeInTheDocument();

    FakeXhr.instances[1].progress(1, 2);
    expect(within(row("b.png")).getByText("50%")).toBeInTheDocument();

    FakeXhr.instances[0].respond(201, { id: "f1" });
    expect(FakeXhr.instances).toHaveLength(4);
    expect(FakeXhr.last.body).toHaveProperty("name", "d.zip");
    expect(within(row("a.pdf")).getByText("Uploaded to /docs")).toBeInTheDocument();
  });

  it("refreshes listings and reports once the queue drains", () => {
    renderTray();
    enqueue("a.txt", "b.txt");
    FakeXhr.instances[0].respond(201, {});
    expect(routerMock.refresh).not.toHaveBeenCalled();
    FakeXhr.instances[1].respond(201, {});
    expect(routerMock.refresh).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith("2 files uploaded");
    expect(screen.getByText("2 uploads complete")).toBeInTheDocument();
  });

  it("cancels an upload: aborts the request and drops the item", async () => {
    const { user } = renderTray();
    enqueue("big.iso");
    const xhr = FakeXhr.last;
    await user.click(screen.getByRole("button", { name: "Cancel big.iso" }));
    expect(xhr.aborted).toBe(true);
    expect(screen.queryByTitle("/docs/big.iso")).not.toBeInTheDocument();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("shows server errors and retries with the same file", async () => {
    const { user } = renderTray();
    enqueue("a.txt");
    FakeXhr.last.respond(413, { message: "Storage quota exceeded" });
    expect(within(row("a.txt")).getByText("Storage quota exceeded")).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("1 upload failed", { description: undefined });

    await user.click(screen.getByRole("button", { name: "Retry a.txt" }));
    expect(FakeXhr.instances).toHaveLength(2);
    expect(FakeXhr.last.body).toHaveProperty("name", "a.txt");
  });

  it("explains rate limiting and network errors", async () => {
    renderTray();
    enqueue("a.txt", "b.txt");
    FakeXhr.instances[1].fail();
    expect(within(row("b.txt")).getByText("Network error")).toBeInTheDocument();

    // A 429 pauses the queue for Retry-After and resumes on its own, five times per file.
    const limited = () => FakeXhr.last.respond(429, { message: "Too many uploads" }, { "retry-after": "0.05" });
    FakeXhr.instances[0].respond(429, { message: "Too many uploads" }, { "retry-after": "0.05" });
    expect(within(row("a.txt")).getByText("Upload limit reached. Resuming automatically…")).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
    for (let retry = 1; retry <= 5; retry++) {
      await waitFor(() => expect(FakeXhr.instances).toHaveLength(2 + retry));
      expect(FakeXhr.last.body).toHaveProperty("name", "a.txt");
      limited();
    }
    expect(within(row("a.txt")).getByText(/rate limit exceeded/)).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("2 uploads failed", { description: undefined });
  });

  it("keeps unfinished uploads (never passwords) and offers retry after a reload", async () => {
    const first = renderTray();
    act(() =>
      enqueueUploads([{ file: file("a.txt"), folderPath: "/docs" }], { ...opts, password: "s3cret" }),
    );
    enqueue("b.txt");
    const saved = localStorage.getItem(STORAGE_KEY)!;
    expect(saved).not.toContain("s3cret");
    expect(JSON.parse(saved)).toHaveLength(2);

    // Simulate the reload: in-memory state is gone, storage remains.
    first.unmount();
    cancelAllUploads();
    localStorage.setItem(STORAGE_KEY, saved);
    useUploads.setState({ userId: null, tasks: [], completed: 0 });
    FakeXhr.reset();
    const { user } = renderTray();

    expect(screen.getByText("2 uploads interrupted")).toBeInTheDocument();
    expect(within(row("a.txt")).queryByRole("button", { name: "Choose file to retry" })).not.toBeInTheDocument();
    await user.click(within(row("b.txt")).getByRole("button", { name: "Choose file to retry" }));

    const input = document.querySelector<HTMLInputElement>('section[aria-label="Uploads"] input[type="file"]')!;
    await user.upload(input, file("other.txt"));
    expect(toast.error).toHaveBeenCalledWith('Choose "b.txt" (the same file) to retry.');

    await user.click(within(row("b.txt")).getByRole("button", { name: "Choose file to retry" }));
    await user.upload(input, file("b.txt"));
    expect(FakeXhr.last.body).toHaveProperty("name", "b.txt");
    expect(FakeXhr.last.headers["X-Folder-Path"]).toBe(encodeURIComponent("/docs"));
  });

  it("warns before leaving the page while uploads run", () => {
    renderTray();
    enqueue("a.txt");
    const ev = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);

    FakeXhr.last.respond(201, {});
    const idle = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(idle);
    expect(idle.defaultPrevented).toBe(false);
  });

  it("asks before closing with active uploads, then cancels them", async () => {
    const confirm = vi.fn().mockReturnValue(true);
    vi.stubGlobal("confirm", confirm);
    const { user } = renderTray();
    enqueue("a.txt");
    const xhr = FakeXhr.last;
    await user.click(screen.getByRole("button", { name: "Cancel all uploads and close" }));
    expect(confirm).toHaveBeenCalledWith("Cancel 1 upload in progress?");
    expect(xhr.aborted).toBe(true);
    expect(screen.queryByRole("region", { name: "Uploads" })).not.toBeInTheDocument();
  });
});
