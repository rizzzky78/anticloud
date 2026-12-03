import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { setVisibility } from "@/actions/files";
import { VisibilityDialog } from "@/components/visibility-dialog";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/files", () => ({ setVisibility: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

function renderDialog(currentVisibility: "PUBLIC" | "PRIVATE" = "PRIVATE") {
  const onOpenChange = vi.fn();
  const onSuccess = vi.fn();
  const utils = setup(
    <VisibilityDialog isOpen onOpenChange={onOpenChange} fileId="f1" currentVisibility={currentVisibility} onSuccess={onSuccess} />,
  );
  return { onOpenChange, onSuccess, ...utils };
}

describe("<VisibilityDialog>", () => {
  it("shows the current visibility", () => {
    renderDialog("PUBLIC");
    expect(screen.getByRole("dialog", { name: "File Access & Visibility" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Visibility" })).toHaveTextContent(/^Public/);
  });

  it("saves the newly selected visibility", async () => {
    const pending = deferred<never>();
    vi.mocked(setVisibility).mockReturnValue(pending.promise);
    const { user, onOpenChange, onSuccess } = renderDialog("PRIVATE");
    await user.click(screen.getByRole("combobox", { name: "Visibility" }));
    await user.click(await screen.findByRole("option", { name: /^Public/ }));
    await user.click(screen.getByRole("button", { name: "Save Settings" }));
    expect(setVisibility).toHaveBeenCalledWith({ fileId: "f1", visibility: "PUBLIC" });
    expect(screen.getByRole("button", { name: "Saving..." })).toBeDisabled();

    pending.resolve(ok({ id: "f1" }) as never);
    await waitFor(() => expect(onSuccess).toHaveBeenCalled());
    expect(toast.success).toHaveBeenCalledWith("File visibility updated");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("submits the unchanged value when saved without changes", async () => {
    vi.mocked(setVisibility).mockResolvedValue(ok({}) as never);
    const { user } = renderDialog("PRIVATE");
    await user.click(screen.getByRole("button", { name: "Save Settings" }));
    expect(setVisibility).toHaveBeenCalledWith({ fileId: "f1", visibility: "PRIVATE" });
  });

  it("toasts the server error on failure", async () => {
    vi.mocked(setVisibility).mockResolvedValue(fail("FORBIDDEN", "Only the owner can change visibility"));
    const { user, onSuccess } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only the owner can change visibility"));
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("falls back to a generic error toast", async () => {
    vi.mocked(setVisibility).mockRejectedValue(undefined);
    const { user } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Save Settings" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to update visibility"));
  });

  it("Cancel closes without saving", async () => {
    const { user, onOpenChange } = renderDialog();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(setVisibility).not.toHaveBeenCalled();
  });
});
