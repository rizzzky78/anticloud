import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { deleteFilePermanently } from "@/actions/file-config";
import { PermanentDeleteButton } from "@/components/permanent-delete-button";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/file-config", () => ({ deleteFilePermanently: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

function renderButton(onDeleted = vi.fn()) {
  return { onDeleted, ...setup(<PermanentDeleteButton fileId="f1" displayName="report.pdf" onDeleted={onDeleted} />) };
}

describe("<PermanentDeleteButton>", () => {
  it("opens a confirmation dialog naming the file without calling the action", async () => {
    const { user } = renderButton();
    await user.click(screen.getByRole("button", { name: "Delete report.pdf permanently" }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Delete permanently?");
    expect(dialog).toHaveTextContent('"report.pdf" and all of its stored data will be removed');
    expect(deleteFilePermanently).not.toHaveBeenCalled();
  });

  it("cancel closes the dialog and deletes nothing", async () => {
    const { user, onDeleted } = renderButton();
    await user.click(screen.getByRole("button", { name: "Delete report.pdf permanently" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(deleteFilePermanently).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("deletes on confirm, toasts, closes and reports the id", async () => {
    const pending = deferred<never>();
    vi.mocked(deleteFilePermanently).mockReturnValue(pending.promise);
    const { user, onDeleted } = renderButton();
    await user.click(screen.getByRole("button", { name: "Delete report.pdf permanently" }));
    await user.click(await screen.findByRole("button", { name: "Delete permanently" }));
    expect(deleteFilePermanently).toHaveBeenCalledWith({ fileId: "f1" });
    // Pending: both dialog buttons are disabled.
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith("f1"));
    expect(toast.success).toHaveBeenCalledWith('Permanently deleted "report.pdf"');
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  });

  it("keeps the dialog open and toasts the error when deletion fails", async () => {
    vi.mocked(deleteFilePermanently).mockResolvedValue(fail("FORBIDDEN", "Only admins can delete permanently"));
    const { user, onDeleted } = renderButton();
    await user.click(screen.getByRole("button", { name: "Delete report.pdf permanently" }));
    await user.click(await screen.findByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only admins can delete permanently"));
    expect(onDeleted).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Delete permanently" })).toBeEnabled());
  });

  it("uses a generic toast for a non-Error rejection", async () => {
    vi.mocked(deleteFilePermanently).mockRejectedValue(null);
    const { user } = renderButton();
    await user.click(screen.getByRole("button", { name: "Delete report.pdf permanently" }));
    await user.click(await screen.findByRole("button", { name: "Delete permanently" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to delete file"));
  });
});
