import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { deleteVersion, getFileVersions, restoreVersion } from "@/actions/versions";
import { FileVersionsPanel } from "@/components/file-versions-panel";
import type { FileVersionEntry } from "@/lib/api/types";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/versions", () => ({ deleteVersion: vi.fn(), getFileVersions: vi.fn(), restoreVersion: vi.fn() }));

const ver = (n: number, over: Partial<FileVersionEntry> = {}): FileVersionEntry => ({
  id: `v${n}`,
  version: n,
  mimeType: "text/plain",
  size: String(n * 1024),
  uploadedBy: { id: "u1", name: "Alice" },
  uploadedById: "u1",
  uploadedAt: new Date(Date.now() - n * 86_400_000).toISOString(),
  supersededAt: new Date().toISOString(),
  scanStatus: null,
  scanSignature: null,
  scannedAt: null,
  scanEngine: null,
  scanBlocked: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getFileVersions).mockResolvedValue(ok([ver(2), ver(1, { uploadedBy: null })]));
});

type Props = Partial<React.ComponentProps<typeof FileVersionsPanel>>;
function renderPanel(props: Props = {}) {
  const onChanged = vi.fn();
  const utils = setup(
    <FileVersionsPanel
      fileId="f1"
      currentVersion={3}
      currentSize="2048"
      currentUpdatedAt={new Date().toISOString()}
      canEdit
      canDelete
      onChanged={onChanged}
      {...props}
    />,
  );
  return { onChanged, ...utils };
}

describe("<FileVersionsPanel>", () => {
  it("shows the current version and the history with download links", async () => {
    renderPanel();
    expect(screen.getByText("Version 3")).toBeInTheDocument();
    expect(screen.getByText(/2 KB · updated/)).toBeInTheDocument();
    expect(screen.getByText("Loading history…")).toBeInTheDocument();
    expect(getFileVersions).toHaveBeenCalledWith({ fileId: "f1" });
    expect(await screen.findByText("Version 2")).toBeInTheDocument();
    expect(screen.getByText(/2 KB · uploaded .* by Alice/)).toBeInTheDocument();
    expect(screen.getByText(/1 KB · uploaded .* ago$/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download version 2" })).toHaveAttribute(
      "href",
      "/api/files/f1/versions/v2?download=1",
    );
  });

  it("shows an empty history", async () => {
    vi.mocked(getFileVersions).mockResolvedValue(ok([]));
    renderPanel();
    expect(await screen.findByText("No previous versions")).toBeInTheDocument();
  });

  it("shows a load error", async () => {
    vi.mocked(getFileVersions).mockResolvedValue(fail("FORBIDDEN", "You cannot view this file"));
    renderPanel();
    expect(await screen.findByText("You cannot view this file")).toBeInTheDocument();
    expect(screen.queryByText("Loading history…")).not.toBeInTheDocument();
  });

  it("viewers can only download", async () => {
    renderPanel({ canEdit: false, canDelete: false });
    await screen.findByText("Version 2");
    expect(screen.queryByRole("button", { name: /Restore version/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Delete version/ })).not.toBeInTheDocument();
  });

  it("editors can restore but not delete", async () => {
    renderPanel({ canEdit: true, canDelete: false });
    await screen.findByText("Version 2");
    expect(screen.getByRole("button", { name: "Restore version 2" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Delete version/ })).not.toBeInTheDocument();
  });

  it("restores a version after confirmation, notifies and reloads", async () => {
    const pending = deferred<never>();
    vi.mocked(restoreVersion).mockReturnValue(pending.promise);
    const { user, onChanged } = renderPanel();
    await user.click(await screen.findByRole("button", { name: "Restore version 1" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Restore version 1?" });
    expect(dialog).toHaveTextContent("The current content is kept in the history");
    await user.click(within(dialog).getByRole("button", { name: "Restore" }));
    expect(restoreVersion).toHaveBeenCalledWith({ versionId: "v1" });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restore version 2", hidden: true })).toBeDisabled();

    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Restored version 1"));
    expect(onChanged).toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(getFileVersions).toHaveBeenCalledTimes(2);
  });

  it("deletes a version after confirmation without notifying the parent", async () => {
    vi.mocked(deleteVersion).mockResolvedValue(ok({ success: true }) as never);
    vi.mocked(getFileVersions).mockResolvedValueOnce(ok([ver(2), ver(1)])).mockResolvedValueOnce(ok([ver(1)]));
    const { user, onChanged } = renderPanel();
    await user.click(await screen.findByRole("button", { name: "Delete version 2" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Delete version 2?" });
    expect(dialog).toHaveTextContent("removed permanently");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(deleteVersion).toHaveBeenCalledWith({ versionId: "v2" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Deleted version 2"));
    await waitFor(() => expect(screen.queryByText("Version 2")).not.toBeInTheDocument());
    expect(onChanged).not.toHaveBeenCalled();
  });

  it("cancel closes the confirmation without acting", async () => {
    const { user } = renderPanel();
    await user.click(await screen.findByRole("button", { name: "Delete version 2" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteVersion).not.toHaveBeenCalled();
  });

  it("toasts a failed action and keeps the dialog open", async () => {
    vi.mocked(restoreVersion).mockResolvedValue(fail("READ_ONLY", "File is read-only"));
    const { user, onChanged } = renderPanel();
    await user.click(await screen.findByRole("button", { name: "Restore version 2" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is read-only"));
    expect(onChanged).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("reloads when the current version changes (e.g. after a replace)", async () => {
    const { rerender, onChanged } = renderPanel();
    await screen.findByText("Version 2");
    rerender(
      <FileVersionsPanel
        fileId="f1"
        currentVersion={4}
        currentSize="10"
        currentUpdatedAt={new Date().toISOString()}
        canEdit
        canDelete
        onChanged={onChanged}
      />,
    );
    await waitFor(() => expect(getFileVersions).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Version 4")).toBeInTheDocument();
  });

  it("badges a blocked version and disables its download", async () => {
    vi.mocked(getFileVersions).mockResolvedValue(
      ok([ver(2, { scanStatus: "INFECTED", scanSignature: "Win.Test.EICAR_HDB-1", scanBlocked: "INFECTED" }), ver(1)]),
    );
    renderPanel();
    expect(await screen.findByText("Blocked: malware")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Download version 2" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download version 2" })).toBeDisabled();
    expect(screen.getByRole("link", { name: "Download version 1" })).toBeInTheDocument();
  });
});
