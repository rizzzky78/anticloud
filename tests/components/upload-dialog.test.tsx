import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { findUploadConflicts } from "@/actions/folders";
import { UploadDialog } from "@/components/upload-dialog";
import { cancelAllUploads, clearInactiveUploads, useUploads } from "@/lib/upload-queue";
import { ok, setup } from "../helpers/components-render";
import { FakeXhr } from "../helpers/components-xhr";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/folders", () => ({ createFolder: vi.fn(), findUploadConflicts: vi.fn() }));
// The real picker validates against server actions; a plain input stands in.
vi.mock("@/components/folder-picker", async () => {
  const { useEffect } = await import("react");
  return {
    choicePath: (c: { parent: string; newName: string | null }) =>
      c.newName ? `${c.parent}/${c.newName}` : c.parent,
    FolderPicker: ({
      id,
      value,
      onChange,
      onValidityChange,
    }: {
      id: string;
      value: { parent: string };
      onChange: (v: { parent: string; newName: null }) => void;
      onValidityChange: (ok: boolean) => void;
    }) => {
      useEffect(() => onValidityChange(true), [onValidityChange]);
      return (
        <input
          id={id}
          aria-label="Destination Folder"
          value={value.parent}
          onChange={(e) => onChange({ parent: e.target.value, newName: null })}
        />
      );
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findUploadConflicts).mockResolvedValue(ok([]));
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => {
  cancelAllUploads();
  clearInactiveUploads();
  useUploads.setState({ userId: null, tasks: [], completed: 0 });
  vi.unstubAllGlobals();
});

function renderDialog(currentFolderPath = "/docs") {
  const onOpenChange = vi.fn();
  const utils = setup(
    <UploadDialog isOpen onOpenChange={onOpenChange} currentFolderPath={currentFolderPath} />,
  );
  const inputs = document.querySelectorAll<HTMLInputElement>('input[type="file"]');
  const fileInput = [...inputs].find((i) => !i.hasAttribute("webkitdirectory"))!;
  const folderInput = [...inputs].find((i) => i.hasAttribute("webkitdirectory"))!;
  return { onOpenChange, fileInput, folderInput, ...utils };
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
  it("starts with the current folder, private visibility, never-expires and an empty selection", () => {
    renderDialog("/docs");
    expect(screen.getByRole("dialog", { name: "Upload Files" })).toBeInTheDocument();
    expect(screen.getByLabelText("Destination Folder")).toHaveValue("/docs");
    expect(screen.getByRole("combobox", { name: "Visibility" })).toHaveTextContent("Private");
    expect(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" })).toHaveTextContent("Never expires");
    expect(screen.getByRole("button", { name: "Start Uploading" })).toBeDisabled();
    expect(screen.queryByText(/Selected \(/)).not.toBeInTheDocument();
  });

  it("lists picked files with sizes and lets them be removed before upload", async () => {
    const { user, fileInput } = renderDialog();
    await user.upload(fileInput, [txt("a.txt", "12345"), txt("b.txt")]);
    expect(screen.getByText("Selected (2 files)")).toBeInTheDocument();
    expect(within(queueRow("a.txt")).getByText("5 B")).toBeInTheDocument();

    await user.click(within(queueRow("a.txt")).getByRole("button", { name: "Remove a.txt" }));
    expect(screen.queryByTitle("a.txt")).not.toBeInTheDocument();
    expect(screen.getByText("Selected (1 files)")).toBeInTheDocument();
  });

  it("adds files dropped on the drop zone", async () => {
    renderDialog();
    const zone = screen.getByText("Drag & drop files or folders here, or click to browse").parentElement!;
    fireEvent.drop(zone, { dataTransfer: { files: [txt("dropped.txt")] } });
    expect(await screen.findByTitle("dropped.txt")).toBeInTheDocument();
  });

  it("refuses files over the 2 GB limit", async () => {
    renderDialog();
    const huge = txt("huge.iso");
    Object.defineProperty(huge, "size", { value: 2 * 1024 * 1024 * 1024 + 1 });
    const zone = screen.getByText("Drag & drop files or folders here, or click to browse").parentElement!;
    fireEvent.drop(zone, { dataTransfer: { files: [huge, txt("ok.txt")] } });
    expect(await screen.findByTitle("ok.txt")).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("File huge.iso is larger than the 2 GB upload limit.");
    expect(screen.queryByTitle("huge.iso")).not.toBeInTheDocument();
  });

  it("hands files to the background queue and closes", async () => {
    const { user, fileInput, onOpenChange } = renderDialog("docs/");
    const a = txt("résumé ä.txt", "abc");
    await user.upload(fileInput, a);
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));

    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(findUploadConflicts).toHaveBeenCalledWith({ entries: [{ folderPath: "/docs/", name: "résumé ä.txt" }] });
    expect(toast.info).toHaveBeenCalledWith("Uploading 1 file in the background");
    expect(FakeXhr.last.method).toBe("POST");
    expect(FakeXhr.last.url).toBe("/api/files/upload");
    expect(FakeXhr.last.body).toBe(a);
    expect(FakeXhr.last.headers).toEqual({
      "X-Display-Name": encodeURIComponent("résumé ä.txt"),
      "Content-Type": "text/plain",
      "X-Folder-Path": encodeURIComponent("/docs/"),
      "X-Visibility": "PRIVATE",
    });
  });

  it("sends visibility, password and a relative TTL", async () => {
    const { user, fileInput } = renderDialog();
    await user.clear(screen.getByLabelText("Destination Folder"));
    await user.type(screen.getByLabelText("Destination Folder"), "/a//b");
    await user.click(screen.getByRole("combobox", { name: "Visibility" }));
    await user.click(await screen.findByRole("option", { name: "Public" }));
    await user.type(screen.getByLabelText("Access Password (optional)"), "pä55");
    await user.click(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" }));
    await user.click(await screen.findByRole("option", { name: "24 hours" }));

    await user.upload(fileInput, txt("a.txt"));
    const before = Date.now();
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
    const h = FakeXhr.last.headers;
    expect(h["X-Folder-Path"]).toBe(encodeURIComponent("/a/b"));
    expect(h["X-Visibility"]).toBe("PUBLIC");
    expect(h["X-File-Password"]).toBe(encodeURIComponent("pä55"));
    const expires = Date.parse(h["X-Expires-At"]);
    expect(expires).toBeGreaterThanOrEqual(before + 24 * 3600_000);
    expect(expires).toBeLessThanOrEqual(Date.now() + 24 * 3600_000);
  });

  it.each(["abc", "a".repeat(129)])("rejects a password of invalid length (%s)", async (pw) => {
    const { user, fileInput, onOpenChange } = renderDialog();
    await user.type(screen.getByLabelText("Access Password (optional)"), pw);
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    expect(toast.error).toHaveBeenCalledWith("Password must be 4-128 characters, or leave it empty.");
    expect(FakeXhr.instances).toHaveLength(0);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("requires a date for a custom expiration", async () => {
    const { user, fileInput } = renderDialog();
    await user.click(screen.getByRole("combobox", { name: "Auto Expiration (TTL)" }));
    await user.click(await screen.findByRole("option", { name: "Custom date…" }));
    await user.upload(fileInput, txt("a.txt"));
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    expect(toast.error).toHaveBeenCalledWith("Pick a future expiration date, or choose “Never expires”.");
    expect(FakeXhr.instances).toHaveLength(0);
  });

  it("recreates folder structure for folder uploads", async () => {
    const { user, folderInput } = renderDialog("/docs");
    const f = txt("a.txt");
    Object.defineProperty(f, "webkitRelativePath", { value: "proj/src/a.txt" });
    await user.upload(folderInput, f);
    expect(screen.getByTitle("proj/src/a.txt")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start Uploading" }));
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(1));
    expect(FakeXhr.last.headers["X-Folder-Path"]).toBe(encodeURIComponent("/docs/proj/src"));
  });

  it("closes without uploading anything", async () => {
    const { user, fileInput, onOpenChange } = renderDialog();
    await user.upload(fileInput, txt("a.txt"));
    await user.click(footerClose());
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(FakeXhr.instances).toHaveLength(0);
  });
});
