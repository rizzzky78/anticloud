import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { renameFile } from "@/actions/files";
import { RenameDialog } from "@/components/rename-dialog";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/files", () => ({ renameFile: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

function renderDialog(props: Partial<React.ComponentProps<typeof RenameDialog>> = {}) {
  const onOpenChange = vi.fn();
  const onSuccess = vi.fn();
  const utils = setup(
    <RenameDialog isOpen onOpenChange={onOpenChange} fileId="f1" currentName="old.txt" onSuccess={onSuccess} {...props} />,
  );
  return { onOpenChange, onSuccess, ...utils };
}

describe("<RenameDialog>", () => {
  it("renders nothing when closed", () => {
    renderDialog({ isOpen: false });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("prefills the current name", () => {
    renderDialog();
    expect(screen.getByRole("dialog", { name: "Rename File" })).toBeInTheDocument();
    expect(screen.getByLabelText("New Name")).toHaveValue("old.txt");
  });

  it("disables Save for a blank / whitespace-only name", async () => {
    const { user } = renderDialog();
    const input = screen.getByLabelText("New Name");
    await user.clear(input);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.type(input, "   ");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await user.type(input, "{Enter}");
    expect(renameFile).not.toHaveBeenCalled();
  });

  it("submits the trimmed name, toasts, closes and calls onSuccess", async () => {
    const pending = deferred<never>();
    vi.mocked(renameFile).mockReturnValue(pending.promise);
    const { user, onOpenChange, onSuccess } = renderDialog();
    const input = screen.getByLabelText("New Name");
    await user.clear(input);
    await user.type(input, "  new name.txt  ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(renameFile).toHaveBeenCalledWith({ fileId: "f1", displayName: "new name.txt" });
    expect(screen.getByRole("button", { name: "Renaming..." })).toBeDisabled();
    expect(input).toBeDisabled();

    pending.resolve(ok({ id: "f1" }) as never);
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenCalledWith("File renamed successfully");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("toasts the server error and stays open on failure", async () => {
    vi.mocked(renameFile).mockResolvedValue(fail("CONFLICT", "A file with that name already exists"));
    const { user, onOpenChange, onSuccess } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A file with that name already exists"));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("falls back to a generic error toast", async () => {
    vi.mocked(renameFile).mockRejectedValue({});
    const { user } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to rename file"));
  });

  it("Cancel asks to close without renaming", async () => {
    const { user, onOpenChange } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(renameFile).not.toHaveBeenCalled();
  });

  it("resets the input to the current name when reopened", async () => {
    const { user, rerender, onOpenChange, onSuccess } = renderDialog();
    await user.clear(screen.getByLabelText("New Name"));
    await user.type(screen.getByLabelText("New Name"), "draft");
    const props = { onOpenChange, onSuccess, fileId: "f1" };
    rerender(<RenameDialog {...props} isOpen={false} currentName="old.txt" />);
    rerender(<RenameDialog {...props} isOpen currentName="renamed.txt" />);
    expect(await screen.findByLabelText("New Name")).toHaveValue("renamed.txt");
  });
});
