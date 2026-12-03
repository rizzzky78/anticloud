import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { unlockFile } from "@/actions/file-config";
import { UnlockForm } from "@/components/unlock-form";
import { routerMock } from "../helpers/next-runtime";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("@/actions/file-config", () => ({ unlockFile: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

describe("<UnlockForm>", () => {
  it("keeps Unlock disabled until a password is typed", async () => {
    const { user } = setup(<UnlockForm fileId="f1" />);
    const input = screen.getByLabelText(/password protected/i);
    expect(input).toHaveAttribute("type", "password");
    const submit = screen.getByRole("button", { name: "Unlock" });
    expect(submit).toBeDisabled();
    await user.type(input, "x");
    expect(submit).toBeEnabled();
  });

  it("submits the password and refreshes the route on success", async () => {
    vi.mocked(unlockFile).mockResolvedValue(ok({ ok: true }) as never);
    const { user } = setup(<UnlockForm fileId="file-42" />);
    await user.type(screen.getByLabelText(/password protected/i), "s3cret!");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(unlockFile).toHaveBeenCalledWith({ fileId: "file-42", password: "s3cret!" });
    await waitFor(() => expect(routerMock.refresh).toHaveBeenCalledTimes(1));
  });

  it("submits on Enter", async () => {
    vi.mocked(unlockFile).mockResolvedValue(ok({ ok: true }) as never);
    const { user } = setup(<UnlockForm fileId="f1" />);
    await user.type(screen.getByLabelText(/password protected/i), "pw{Enter}");
    expect(unlockFile).toHaveBeenCalledWith({ fileId: "f1", password: "pw" });
  });

  it("disables the input and button while pending", async () => {
    const pending = deferred<never>();
    vi.mocked(unlockFile).mockReturnValue(pending.promise);
    const { user } = setup(<UnlockForm fileId="f1" />);
    await user.type(screen.getByLabelText(/password protected/i), "pw");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(screen.getByLabelText(/password protected/i)).toBeDisabled();
    expect(screen.getByRole("button")).toBeDisabled();
    expect(screen.queryByText("Unlock")).not.toBeInTheDocument();
    pending.resolve(ok({ ok: true }) as never);
    await waitFor(() => expect(screen.getByRole("button", { name: "Unlock" })).toBeEnabled());
  });

  it("shows the server-provided message on a wrong password", async () => {
    vi.mocked(unlockFile).mockResolvedValue(ok({ ok: false, message: "Incorrect password." }) as never);
    const { user } = setup(<UnlockForm fileId="f1" />);
    await user.type(screen.getByLabelText(/password protected/i), "nope");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText("Incorrect password.")).toBeInTheDocument();
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });

  it("uses a generic message when a wrong-password result has no message", async () => {
    vi.mocked(unlockFile).mockResolvedValue(ok({ ok: false }) as never);
    const { user } = setup(<UnlockForm fileId="f1" />);
    await user.type(screen.getByLabelText(/password protected/i), "nope");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText("Unable to unlock.")).toBeInTheDocument();
  });

  it("shows a generic message when the action fails (e.g. rate limited) and clears it on retry", async () => {
    vi.mocked(unlockFile).mockResolvedValueOnce(fail("RATE_LIMITED", "Too many attempts"));
    const { user } = setup(<UnlockForm fileId="f1" />);
    await user.type(screen.getByLabelText(/password protected/i), "nope");
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText("Unable to unlock.")).toBeInTheDocument();
    expect(screen.queryByText("Too many attempts")).not.toBeInTheDocument();

    vi.mocked(unlockFile).mockResolvedValueOnce(ok({ ok: true }) as never);
    await user.click(screen.getByRole("button", { name: "Unlock" }));
    await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
    expect(screen.queryByText("Unable to unlock.")).not.toBeInTheDocument();
  });
});
