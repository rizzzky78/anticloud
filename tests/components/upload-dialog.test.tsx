import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { UploadDialog } from "@/components/upload-dialog";
import { setup } from "../helpers/components-render";
import { FakeXhr } from "../helpers/components-xhr";

vi.mock("sonner", () => import("../helpers/components-sonner"));

beforeEach(() => {
  vi.clearAllMocks();
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => vi.unstubAllGlobals());

function renderDialog(currentFolderPath = "/docs") {
  const onOpenChange = vi.fn();
  const onSuccess = vi.fn();
  const utils = setup(
    <UploadDialog isOpen onOpenChange={onOpenChange} currentFolderPath={currentFolderPath} onSuccess={onSuccess} />,
  );
  const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
  const fileInput = [...inputs].find((i) => !i.hasAttribute("webkitdirectory"))!;
  const folderInput = [...inputs].find((i) => i.hasAttribute("webkitdirectory"))!;
  return { onOpenChange, onSuccess, fileInput, folderInput, ...utils };
}

const txt = (name: string, content = "hello", type = "text/plain") => new File([content], name, { type });

/** The footer "Close" button (the dialog's corner X is also named "Close"). */
function footerClose() {
  return screen
    .getAllByRole("button", { name: "Close" })
    .find((b) => b.closest('[data-slot="dialog-footer"]'))!;
}

function queueRow(name: string) {
  return screen.getByTitle(name).closest(".bg-card") as HTMLElement;
}

describe("<UploadDialog>", () => {
  it("starts with the current folder, private visibility, never-expires and an empty queue", () => {
    renderDialog("/docs");
    expect(screen.getByRole("dialog", { name: "Upload Files" })).toBeInTheDocument();
    expect(screen.getByLabelText("Destination Folder")).toHaveValue("/docs");
    expect(screen.getByRole("combobox", { name: "Visibility" })).toHaveTextContent("Private");
    expect(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" })).toHaveTextContent("Never expires");
    expect(screen.getByText("Files are kept until manually deleted.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start Uploading" })).toBeDisabled();
    expect(screen.queryByText(/Upload Queue/)).not.toBeInTheDocument();
  });

  it("queues picked files with sizes and lets them be removed before upload", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, [txt("a.txt", "12345"), txt("b.txt")]);
    expect(screen.getByText("Upload Queue (2 files)")).toBeInTheDocument();
    expect(within(queueRow("a.txt")).getByText("Waiting...")).toBeInTheDocument();
    expect(within(queueRow("a.txt")).getByText("5 B")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start Uploading" })).toBeEnabled();

    await user.click(within(queueRow("a.txt")).getByRole("button"));
    expect(screen.queryByTitle("a.txt")).not.toBeInTheDocument();
    expect(screen.getByText("Upload Queue (1 files)")).toBeInTheDocument();
  });

  it("queues files dropped on the drop zone", () => {
    renderDialog();
    const zone = screen.getByText("Drag & drop files here, or click to browse").parentElement!;
    fireEvent.dragEnter(zone, { dataTransfer: { files: [] } });
    expect(zone.className).toContain("border-primary");
    fireEvent.dragLeave(zone, { dataTransfer: { files: [] } });
    expect(zone.className).not.toContain("bg-primary/5");
    fireEvent.drop(zone, { dataTransfer: { files: [txt("dropped.txt")] } });
    expect(screen.getByTitle("dropped.txt")).toBeInTheDocument();
  });

  it("refuses files over the 2 GiB limit", () => {
    renderDialog();
    const huge = txt("huge.iso");
    Object.defineProperty(huge, "size", { value: 2 * 1024 * 1024 * 1024 + 1 });
    const zone = screen.getByText("Drag & drop files here, or click to browse").parentElement!;
    fireEvent.drop(zone, { dataTransfer: { files: [huge, txt("ok.txt")] } });
    expect(toast.error).toHaveBeenCalledWith("File huge.iso exceeds the 2 GiB upload limit.");
    expect(screen.queryByTitle("huge.iso")).not.toBeInTheDocument();
    expect(screen.getByTitle("ok.txt")).toBeInTheDocument();
  });

  it("uploads sequentially with the exact headers, shows progress, then reports success", async () => {
    const { user, fileInput, onSuccess } = renderDialog("docs/");
    const a = txt("résumé ä.txt", "abc");
    const b = new File([new Uint8Array(4)], "blob", { type: "" });
    await user.upload(fileInput, [a, b]);
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));

    expect(FakeXhr.instances).toHaveLength(1);
    const first = FakeXhr.last;
    expect(first.method).toBe("POST");
    expect(first.url).toBe("/api/files/upload");
    expect(first.body).toBe(a);
    expect(first.headers).toEqual({
      "Content-Length": "3",
      "X-Display-Name": encodeURIComponent("résumé ä.txt"),
      "Content-Type": "text/plain",
      "X-Folder-Path": encodeURIComponent("/docs/"),
      "X-Visibility": "PRIVATE",
    });
    // While uploading: settings locked, pause available, remove buttons hidden.
    expect(screen.getByLabelText("Destination Folder")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Pause Upload" })).toBeInTheDocument();
    expect(within(queueRow("blob")).queryByRole("button")).not.toBeInTheDocument();

    first.progress(1, 2);
    expect(within(queueRow("résumé ä.txt")).getByText("50%")).toBeInTheDocument();
    expect(within(queueRow("résumé ä.txt")).getByText("Uploading...")).toBeInTheDocument();

    first.respond(201, { id: "f1" });
    expect(within(queueRow("résumé ä.txt")).getByText("Complete")).toBeInTheDocument();
    expect(FakeXhr.instances).toHaveLength(2);
    expect(FakeXhr.last.headers["Content-Type"]).toBe("application/octet-stream");
    expect(onSuccess).not.toHaveBeenCalled();

    FakeXhr.last.respond(201, "");
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith("All uploads completed");
    expect(screen.getByRole("button", { name: "Start Uploading" })).toBeDisabled();
  });

  it("sends visibility, password and a relative TTL", async () => {
    const { user, fileInput } = renderDialog();
    await user.clear(screen.getByLabelText("Destination Folder"));
    await user.type(screen.getByLabelText("Destination Folder"), "/a//b");
    await user.click(screen.getByRole("combobox", { name: "Visibility" }));
    await user.click(await screen.findByRole("option", { name: "Public" }));
    expect(screen.getByText(/Public files are visible to anyone/)).toBeInTheDocument();
    await user.type(screen.getByLabelText("Access Password (optional)"), "pä55");
    await user.click(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" }));
    await user.click(await screen.findByRole("option", { name: "24 hours" }));
    expect(screen.getByText("Once expired, the file becomes inaccessible and is soft-deleted.")).toBeInTheDocument();

    await user.upload(fileInput, txt("a.txt"));
    const before = Date.now();
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    const h = FakeXhr.last.headers;
    expect(h["X-Folder-Path"]).toBe(encodeURIComponent("/a/b"));
    expect(h["X-Visibility"]).toBe("PUBLIC");
    expect(h["X-File-Password"]).toBe(encodeURIComponent("pä55"));
    const expires = Date.parse(h["X-Expires-At"]);
    expect(expires).toBeGreaterThanOrEqual(before + 24 * 3600_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
  });

  it.each(["abc", "123456789"])("rejects a password of invalid length (%s)", async (pw) => {
    const { user, fileInput } = renderDialog();
    await user.type(screen.getByLabelText("Access Password (optional)"), pw);
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    expect(toast.error).toHaveBeenCalledWith("Password must be 4-8 characters, or leave it empty.");
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it("requires a date for a custom expiration", async () => {
    const { user, fileInput } = renderDialog();
    await user.click(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" }));
    await user.click(await screen.findByRole("option", { name: "Custom date…" }));
    expect(screen.getByRole("button", { name: "Pick a date" })).toBeInTheDocument();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    expect(toast.error).toHaveBeenCalledWith("Pick a future expiration date, or choose “Never expires”.");
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it("sends a picked custom expiration date", async () => {
    const { user, fileInput } = renderDialog();
    await user.click(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" }));
    await user.click(await screen.findByRole("option", { name: "Custom date…" }));
    await user.click(screen.getByRole("button", { name: "Pick a date" }));
    await user.click(await screen.findByRole("button", { name: /next month/i }));
    const grid = screen.getByRole("grid");
    const day15 = within(grid)
      .getAllByRole("button")
      .find((b) => b.textContent === "15")!;
    await user.click(day15);
    await user.keyboard("{Escape}");

    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    const expires = new Date(FakeXhr.last.headers["X-Expires-At"]);
    expect(expires.getDate()).toBe(15);
    expect(expires.getTime()).toBeGreaterThan(Date.now());
  });

  it("recreates folder structure for folder uploads", async () => {
    const { user, folderInput } = renderDialog("/docs");
    const f = txt("a.txt");
    Object.defineProperty(f, "webkitRelativePath", { value: "proj/src/a.txt" });
    await user.upload(folderInput, f);
    expect(screen.getByTitle("proj/src/a.txt")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    expect(FakeXhr.last.headers["X-Folder-Path"]).toBe(encodeURIComponent("/docs/proj/src"));
  });

  it("toasts duplicates reported by the server", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    FakeXhr.last.respond(201, { duplicates: [{ displayName: "copy.txt", folderPath: "/old" }] });
    expect(toast.info).toHaveBeenCalledWith('"a.txt" is identical to "copy.txt" in /old.');
  });

  it("stops on a server error, shows its message, and retries only the unfinished files", async () => {
    const { user, fileInput, onSuccess } = renderDialog();
    await user.upload(fileInput, [txt("a.txt"), txt("b.txt")]);
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    FakeXhr.last.respond(201, {});
    FakeXhr.last.respond(413, { code: "BAD_REQUEST", message: "Storage quota exceeded" });
    expect(toast.error).toHaveBeenCalledWith("Upload failed for b.txt: Storage quota exceeded");
    expect(within(queueRow("b.txt")).getByText("Storage quota exceeded")).toBeInTheDocument();
    expect(within(queueRow("a.txt")).queryByRole("button")).not.toBeInTheDocument();
    expect(within(queueRow("b.txt")).getByRole("button")).toBeInTheDocument();
    expect(onSuccess).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    expect(FakeXhr.instances).toHaveLength(3);
    expect(FakeXhr.last.body).toHaveProperty("name", "b.txt");
    FakeXhr.last.respond(201, {});
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
  });

  it("explains rate limiting", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    FakeXhr.last.respond(429, { code: "RATE_LIMITED", message: "Too many requests" });
    expect(toast.error).toHaveBeenCalledWith(
      "Upload failed for a.txt: Slow down. Upload rate limit exceeded. Please wait a moment.",
    );
  });

  it("uses a generic message for an unparsable error body", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    FakeXhr.last.respond(500, "<html>");
    expect(toast.error).toHaveBeenCalledWith("Upload failed for a.txt: Upload failed");
  });

  it("reports network errors", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    FakeXhr.last.fail();
    expect(toast.error).toHaveBeenCalledWith("Network error uploading a.txt");
    expect(within(queueRow("a.txt")).getByText("Network error")).toBeInTheDocument();
  });

  it("pauses an active upload, aborting the request", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    const xhr = FakeXhr.last;
    await user.click(screen.getByRole("button", { name: "Pause Upload" }));
    expect(xhr.aborted).toBe(true);
    expect(toast.info).toHaveBeenCalledWith("Upload paused");
    expect(within(queueRow("a.txt")).getByText("Waiting...")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start Uploading" })).toBeEnabled();
  });

  it("closes immediately when idle", async () => {
    const { user, onOpenChange } = renderDialog();
    await user.click(footerClose());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("asks before closing during an upload and stays open if declined", async () => {
    const confirm = vi.fn().mockReturnValue(false);
    vi.stubGlobal("confirm", confirm);
    const { user, fileInput, onOpenChange } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    await user.click(footerClose());
    expect(confirm).toHaveBeenCalledWith("Uploading is in progress. Are you sure you want to close and cancel?");
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(FakeXhr.last.aborted).toBe(false);
  });

  it("cancels the upload and closes when confirmed", async () => {
    vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
    const { user, fileInput, onOpenChange } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    await user.click(footerClose());
    expect(FakeXhr.last.aborted).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
