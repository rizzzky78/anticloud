import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { moveFile } from "@/actions/files";
import { MoveDialog } from "@/components/move-dialog";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/files", () => ({ moveFile: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

function renderDialog(props: Partial<React.ComponentProps<typeof MoveDialog>> = {}) {
  const onOpenChange = vi.fn();
  const onSuccess = vi.fn();
  const utils = setup(
    <MoveDialog
      isOpen
      onOpenChange={onOpenChange}
      fileId="f1"
      currentFolder="/docs"
      folderPaths={["/docs", "/photos", "/"]}
      onSuccess={onSuccess}
      {...props}
    />,
  );
  return { onOpenChange, onSuccess, ...utils };
}

async function moveToCustom(user: ReturnType<typeof setup>["user"], path: string) {
  await user.click(screen.getByRole("button", { name: "New Folder" }));
  await user.type(screen.getByLabelText("Custom Folder Path"), path);
  await user.click(screen.getByRole("button", { name: "Move" }));
}

describe("<MoveDialog>", () => {
  it("lists root once plus every folder, with the current folder selected", async () => {
    const { user } = renderDialog();
    const select = screen.getByRole("combobox", { name: "Select Folder" });
    expect(select).toHaveTextContent("/docs");
    await user.click(select);
    const options = await screen.findAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual(["Root (/)", "/docs", "/photos"]);
  });

  it("moves to a chosen existing folder", async () => {
    const pending = deferred<never>();
    vi.mocked(moveFile).mockReturnValue(pending.promise);
    const { user, onOpenChange, onSuccess } = renderDialog();
    await user.click(screen.getByRole("combobox", { name: "Select Folder" }));
    await user.click(await screen.findByRole("option", { name: "/photos" }));
    await user.click(screen.getByRole("button", { name: "Move" }));
    expect(moveFile).toHaveBeenCalledWith({ fileId: "f1", folderPath: "/photos" });
    expect(screen.getByRole("button", { name: "Moving..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();

    pending.resolve(ok({ id: "f1" }) as never);
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith("File moved to /photos");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("moves to root", async () => {
    vi.mocked(moveFile).mockResolvedValue(ok({}) as never);
    const { user } = renderDialog();
    await user.click(screen.getByRole("combobox", { name: "Select Folder" }));
    await user.click(await screen.findByRole("option", { name: "Root (/)" }));
    await user.click(screen.getByRole("button", { name: "Move" }));
    expect(moveFile).toHaveBeenCalledWith({ fileId: "f1", folderPath: "/" });
  });

  it("normalizes a custom path: adds leading slash, collapses slashes, drops trailing slash", async () => {
    vi.mocked(moveFile).mockResolvedValue(ok({}) as never);
    const { user } = renderDialog();
    await moveToCustom(user, "  documents//finance/  ");
    expect(moveFile).toHaveBeenCalledWith({ fileId: "f1", folderPath: "/documents/finance" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("File moved to /documents/finance"));
  });

  it("disables Move while the custom path is empty or blank", async () => {
    const { user } = renderDialog();
    await user.click(screen.getByRole("button", { name: "New Folder" }));
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
    await user.type(screen.getByLabelText("Custom Folder Path"), "   ");
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
    await user.type(screen.getByLabelText("Custom Folder Path"), "{Enter}");
    expect(moveFile).not.toHaveBeenCalled();
    expect(screen.getByText("A new folder appears once the file is in it.")).toBeInTheDocument();
  });

  it("can switch back from a custom path to the folder picker", async () => {
    const { user } = renderDialog();
    await user.click(screen.getByRole("button", { name: "New Folder" }));
    await user.click(screen.getByRole("button", { name: "Choose Existing" }));
    expect(screen.getByRole("combobox", { name: "Select Folder" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Custom Folder Path")).not.toBeInTheDocument();
  });

  it("toasts the server error on failure and stays open", async () => {
    vi.mocked(moveFile).mockResolvedValue(fail("BAD_REQUEST", "Invalid folder path"));
    const { user, onSuccess, onOpenChange } = renderDialog();
    await moveToCustom(user, "/bad");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invalid folder path"));
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("falls back to a generic error toast", async () => {
    vi.mocked(moveFile).mockRejectedValue(null);
    const { user } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to move file"));
  });

  it("resets custom mode when reopened", async () => {
    const { user, rerender, onOpenChange, onSuccess } = renderDialog();
    await user.click(screen.getByRole("button", { name: "New Folder" }));
    const props = { onOpenChange, onSuccess, fileId: "f1", folderPaths: ["/docs"] };
    rerender(<MoveDialog {...props} isOpen={false} currentFolder="/docs" />);
    rerender(<MoveDialog {...props} isOpen currentFolder="/docs" />);
    expect(await screen.findByRole("combobox", { name: "Select Folder" })).toBeInTheDocument();
  });
});
