import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import TwoFactorPage from "@/app/(auth)/two-factor/page";
import { deferred, setup } from "../../../../helpers/components-render";
import { routerMock } from "../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({
  authClient: { twoFactor: { verifyTotp: vi.fn(), verifyBackupCode: vi.fn() } },
}));

// input-otp probes the caret position with elementFromPoint, which jsdom lacks.
document.elementFromPoint ??= () => null;

beforeEach(() => vi.clearAllMocks());

type AuthResult = { data: unknown; error: { status: number; message?: string; code?: string } | null };
const okRes: AuthResult = { data: { token: "t" }, error: null };
const errRes = (status: number, code?: string): AuthResult => ({ data: null, error: { status, message: "x", code } });

const verifyButton = () => screen.getByRole("button", { name: "Verify" });

describe("Two-factor page", () => {
  it("asks for the authenticator code by default", () => {
    setup(<TwoFactorPage />);
    expect(screen.getByRole("heading", { level: 1, name: "Two-factor check" })).toBeInTheDocument();
    expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveAttribute("inputmode", "numeric");
    expect(verifyButton()).toBeDisabled();
    expect(screen.getByRole("link", { name: "Back to sign in" })).toHaveAttribute("href", "/sign-in");
  });

  it("verifies automatically once six digits are entered", async () => {
    vi.mocked(authClient.twoFactor.verifyTotp).mockResolvedValue(okRes as never);
    const { user } = setup(<TwoFactorPage />);
    await user.type(screen.getByRole("textbox"), "123456");
    await waitFor(() => expect(authClient.twoFactor.verifyTotp).toHaveBeenCalledWith({ code: "123456", trustDevice: false }));
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("can trust the device for 30 days", async () => {
    vi.mocked(authClient.twoFactor.verifyTotp).mockResolvedValue(okRes as never);
    const { user } = setup(<TwoFactorPage />);
    await user.click(screen.getByRole("checkbox", { name: "Trust this device for 30 days" }));
    await user.type(screen.getByRole("textbox"), "654321");
    await waitFor(() => expect(authClient.twoFactor.verifyTotp).toHaveBeenCalledWith({ code: "654321", trustDevice: true }));
  });

  it("enables Verify only with a complete code", async () => {
    const pending = deferred<AuthResult>();
    vi.mocked(authClient.twoFactor.verifyTotp).mockReturnValue(pending.promise as never);
    const { user } = setup(<TwoFactorPage />);
    await user.type(screen.getByRole("textbox"), "12345");
    expect(verifyButton()).toBeDisabled();
    await user.type(screen.getByRole("textbox"), "6");
    // Auto-submit starts; the button shows a spinner while verifying.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Verify" })).not.toBeInTheDocument());
    pending.resolve(okRes);
    await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
  });

  it.each([
    [429, "Too many attempts. Please wait a moment and try again."],
    [400, "Invalid code. Try again."],
  ])("toasts a %s for the TOTP code and stays", async (status, message) => {
    vi.mocked(authClient.twoFactor.verifyTotp).mockResolvedValue(errRes(status) as never);
    const { user } = setup(<TwoFactorPage />);
    await user.type(screen.getByRole("textbox"), "000000");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message));
    expect(routerMock.push).not.toHaveBeenCalled();
    expect(verifyButton()).toBeEnabled();
  });

  it("sends an expired pending session back to sign-in", async () => {
    vi.mocked(authClient.twoFactor.verifyTotp).mockResolvedValue(errRes(401, "INVALID_TWO_FACTOR_COOKIE") as never);
    const { user } = setup(<TwoFactorPage />);
    await user.type(screen.getByRole("textbox"), "111111");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Your sign-in expired. Please sign in again."));
    expect(routerMock.push).toHaveBeenCalledWith("/sign-in");
  });

  it("keeps the user on the page when a wrong code also answers 401", async () => {
    vi.mocked(authClient.twoFactor.verifyTotp).mockResolvedValue(errRes(401, "INVALID_CODE") as never);
    const { user } = setup(<TwoFactorPage />);
    await user.type(screen.getByRole("textbox"), "222222");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toast.error).not.toHaveBeenCalledWith("Your sign-in expired. Please sign in again.");
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  describe("backup code", () => {
    async function switchToBackup() {
      const utils = setup(<TwoFactorPage />);
      await utils.user.click(screen.getByRole("button", { name: "Use a backup code instead" }));
      return utils;
    }

    it("switches modes back and forth", async () => {
      const { user } = await switchToBackup();
      expect(screen.getByText("Enter one of the backup codes you saved when enabling two-factor.")).toBeInTheDocument();
      expect(screen.getByPlaceholderText("xxxxx-xxxxx")).toHaveAttribute("autocomplete", "one-time-code");
      await user.click(screen.getByRole("button", { name: "Use the authenticator app instead" }));
      expect(screen.getByText("Enter the 6-digit code from your authenticator app.")).toBeInTheDocument();
    });

    it("needs at least 6 non-space characters and sends the trimmed code", async () => {
      vi.mocked(authClient.twoFactor.verifyBackupCode).mockResolvedValue(okRes as never);
      const { user } = await switchToBackup();
      const input = screen.getByPlaceholderText("xxxxx-xxxxx");
      await user.type(input, "  abc  ");
      expect(verifyButton()).toBeDisabled();
      await user.clear(input);
      await user.type(input, "  abcde-12345 ");
      await user.click(verifyButton());
      await waitFor(() =>
        expect(authClient.twoFactor.verifyBackupCode).toHaveBeenCalledWith({ code: "abcde-12345", trustDevice: false }),
      );
      expect(authClient.twoFactor.verifyTotp).not.toHaveBeenCalled();
      await waitFor(() => expect(routerMock.push).toHaveBeenCalledWith("/files"));
    });

    it("toasts an invalid backup code", async () => {
      vi.mocked(authClient.twoFactor.verifyBackupCode).mockResolvedValue(errRes(400) as never);
      const { user } = await switchToBackup();
      await user.type(screen.getByPlaceholderText("xxxxx-xxxxx"), "zzzzz-00000{Enter}");
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invalid backup code."));
      expect(routerMock.push).not.toHaveBeenCalled();
    });
  });
});
