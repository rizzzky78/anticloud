import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { AccountSecurity } from "@/components/account-security";
import { PASSWORD_MIN_LENGTH } from "@/lib/password-policy";
import { routerMock } from "../helpers/next-runtime";
import { setup, stubClipboard } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    changePassword: vi.fn(),
    listSessions: vi.fn(),
    revokeSession: vi.fn(),
    revokeOtherSessions: vi.fn(),
    twoFactor: { enable: vi.fn(), verifyTotp: vi.fn(), disable: vi.fn(), generateBackupCodes: vi.fn() },
  },
}));

const okRes = <T,>(data: T) => ({ data, error: null }) as never;
const errRes = (message: string) => ({ data: null, error: { message, status: 400 } }) as never;

const CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const SAFARI_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
const SESSIONS = [
  { id: "s1", token: "tok-current", ipAddress: "10.0.0.1", userAgent: CHROME_WIN, createdAt: new Date(Date.now() - 3600_000).toISOString(), expiresAt: "" },
  { id: "s2", token: "tok-phone", ipAddress: null, userAgent: SAFARI_IOS, createdAt: new Date().toISOString(), expiresAt: "" },
  { id: "s3", token: "tok-x", ipAddress: "1.2.3.4", userAgent: null, createdAt: new Date(Date.now() - 86_400_000).toISOString(), expiresAt: "" },
];
// The component sorts the returned array in place, so every test gets fresh copies.
const sessions = SESSIONS;

// input-otp probes the caret position with elementFromPoint, which jsdom lacks.
document.elementFromPoint ??= () => null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authClient.listSessions).mockImplementation(async () => okRes(SESSIONS.map((s) => ({ ...s }))));
});

function renderIt(twoFactorEnabled = false) {
  return setup(<AccountSecurity twoFactorEnabled={twoFactorEnabled} currentSessionToken="tok-current" />);
}

describe("<AccountSecurity> password", () => {
  async function fill(user: ReturnType<typeof setup>["user"], cur: string, next: string, confirm: string) {
    await user.type(screen.getByLabelText("Current password"), cur);
    await user.type(screen.getByLabelText("New password"), next);
    if (confirm) await user.type(screen.getByLabelText("Confirm new password"), confirm);
  }
  const longPw = "x".repeat(PASSWORD_MIN_LENGTH);

  it("requires all fields", async () => {
    const { user } = renderIt();
    expect(screen.getByRole("button", { name: "Change password" })).toBeDisabled();
    await fill(user, "old", longPw, "");
    expect(screen.getByRole("button", { name: "Change password" })).toBeDisabled();
  });

  it("enforces the minimum length and matching confirmation", async () => {
    const { user } = renderIt();
    await fill(user, "old", "short", "short");
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(toast.error).toHaveBeenCalledWith(`New password must be at least ${PASSWORD_MIN_LENGTH} characters`);
    await user.clear(screen.getByLabelText("New password"));
    await user.type(screen.getByLabelText("New password"), longPw);
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(toast.error).toHaveBeenCalledWith("New passwords do not match");
    expect(authClient.changePassword).not.toHaveBeenCalled();
  });

  it("changes the password, revoking other sessions by default, and clears the form", async () => {
    vi.mocked(authClient.changePassword).mockResolvedValue(okRes({}));
    const { user } = renderIt();
    await fill(user, "old-pass", longPw, longPw);
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(authClient.changePassword).toHaveBeenCalledWith({
      currentPassword: "old-pass",
      newPassword: longPw,
      revokeOtherSessions: true,
    });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Password changed"));
    expect(screen.getByLabelText("Current password")).toHaveValue("");
  });

  it("can keep other sessions and shows the server error", async () => {
    vi.mocked(authClient.changePassword).mockResolvedValue(errRes("Invalid password"));
    const { user } = renderIt();
    await user.click(screen.getByRole("checkbox", { name: "Sign out of all other devices" }));
    await fill(user, "wrong", longPw, longPw);
    await user.click(screen.getByRole("button", { name: "Change password" }));
    expect(authClient.changePassword).toHaveBeenCalledWith(expect.objectContaining({ revokeOtherSessions: false }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invalid password"));
    expect(screen.getByLabelText("Current password")).toHaveValue("wrong");
  });
});

describe("<AccountSecurity> two-factor", () => {
  it("enables 2FA: password, QR + secret, code, backup codes", async () => {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValue(
      okRes({ totpURI: "otpauth://totp/anticloud:alice?secret=JBSWY3DPEHPK3PXP&issuer=anticloud", backupCodes: ["aaaa-1111", "bbbb-2222"] }),
    );
    vi.mocked(authClient.twoFactor.verifyTotp).mockResolvedValueOnce(errRes("bad")).mockResolvedValueOnce(okRes({}));
    const { user } = renderIt(false);
    expect(screen.getByText("Off")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Turn on/ }));
    const dialog = await screen.findByRole("dialog", { name: "Set up two-factor authentication" });
    expect(within(dialog).getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.type(within(dialog).getByLabelText("Confirm with your password"), "pw");
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(authClient.twoFactor.enable).toHaveBeenCalledWith({ password: "pw" });

    const img = await within(dialog).findByRole("img", { name: "Two-factor QR code" });
    expect(img.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(dialog).toHaveTextContent("JBSWY3DPEHPK3PXP");
    const verify = within(dialog).getByRole("button", { name: "Verify and turn on" });
    expect(verify).toBeDisabled();
    await user.type(within(dialog).getByRole("textbox"), "123456");
    await user.click(verify);
    expect(authClient.twoFactor.verifyTotp).toHaveBeenCalledWith({ code: "123456" });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That code did not match. Check your app and try again."));
    await user.click(verify);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Two-factor authentication is on"));
    expect(await within(dialog).findByText("aaaa-1111")).toBeInTheDocument();

    const writeText = stubClipboard();
    await user.click(within(dialog).getByRole("button", { name: /Copy/ }));
    expect(writeText).toHaveBeenCalledWith("aaaa-1111\nbbbb-2222");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Backup codes copied"));
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("toasts a wrong password when starting setup", async () => {
    vi.mocked(authClient.twoFactor.enable).mockResolvedValue(errRes("Invalid password"));
    const { user } = renderIt(false);
    await user.click(screen.getByRole("button", { name: /Turn on/ }));
    await user.type(await screen.findByLabelText("Confirm with your password"), "bad");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invalid password"));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("turns 2FA off", async () => {
    vi.mocked(authClient.twoFactor.disable).mockResolvedValueOnce(errRes("Invalid password")).mockResolvedValueOnce(okRes({}));
    const { user } = renderIt(true);
    expect(screen.getByText("On")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Turn off/ }));
    const dialog = await screen.findByRole("dialog", { name: "Turn off two-factor authentication" });
    await user.type(within(dialog).getByLabelText("Confirm with your password"), "pw");
    await user.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Invalid password"));
    await user.click(within(dialog).getByRole("button", { name: "Turn off" }));
    expect(authClient.twoFactor.disable).toHaveBeenLastCalledWith({ password: "pw" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Two-factor authentication is off"));
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("regenerates backup codes", async () => {
    vi.mocked(authClient.twoFactor.generateBackupCodes).mockResolvedValue(okRes({ backupCodes: ["cccc-3333"] }));
    const { user } = renderIt(true);
    await user.click(screen.getByRole("button", { name: "New backup codes" }));
    const dialog = await screen.findByRole("dialog", { name: "Generate new backup codes" });
    expect(dialog).toHaveTextContent("Your previous backup codes stop working.");
    await user.type(within(dialog).getByLabelText("Confirm with your password"), "pw");
    await user.click(within(dialog).getByRole("button", { name: "Generate" }));
    expect(await within(dialog).findByText("cccc-3333")).toBeInTheDocument();
  });

  it("cancel closes the dialog", async () => {
    const { user } = renderIt(true);
    await user.click(screen.getByRole("button", { name: "New backup codes" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
});

describe("<AccountSecurity> sessions", () => {
  it("lists sessions newest first, describing devices and marking this one", async () => {
    renderIt();
    const items = await screen.findAllByRole("listitem");
    expect(items.map((i) => i.querySelector("span")!.textContent)).toEqual([
      "Safari on iOS",
      "Chrome on Windows",
      "Unknown device",
    ]);
    expect(within(items[1]).getByText("This device")).toBeInTheDocument();
    expect(within(items[1]).queryByRole("button")).not.toBeInTheDocument();
    expect(items[0]).toHaveTextContent("Unknown IP");
    // Each revoke button names the device it signs out (title keeps the short hint).
    expect(within(items[0]).getByRole("button", { name: "Sign out Safari on iOS" })).toHaveAttribute("title", "Sign out this device");
    expect(within(items[2]).getByRole("button", { name: "Sign out Unknown device" })).toBeInTheDocument();
    expect(screen.getAllByTitle("Sign out this device")).toHaveLength(2);
  });

  it("signs out one device and reloads", async () => {
    vi.mocked(authClient.revokeSession).mockResolvedValue(okRes({}));
    const { user } = renderIt();
    const items = await screen.findAllByRole("listitem");
    await user.click(within(items[0]).getByRole("button", { name: "Sign out Safari on iOS" }));
    expect(authClient.revokeSession).toHaveBeenCalledWith({ token: "tok-phone" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Device signed out"));
    expect(authClient.listSessions).toHaveBeenCalledTimes(2);
  });

  it("signs out all other devices", async () => {
    vi.mocked(authClient.revokeOtherSessions).mockResolvedValue(okRes({}));
    const { user } = renderIt();
    await user.click(await screen.findByRole("button", { name: "Sign out others" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Signed out of all other devices"));
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("toasts revoke failures", async () => {
    vi.mocked(authClient.revokeSession).mockResolvedValue(errRes("Session not found"));
    vi.mocked(authClient.revokeOtherSessions).mockResolvedValue(errRes("Too many requests"));
    const { user } = renderIt();
    const items = await screen.findAllByRole("listitem");
    await user.click(within(items[0]).getByRole("button", { name: "Sign out Safari on iOS" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Session not found"));
    await user.click(screen.getByRole("button", { name: "Sign out others" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Too many requests"));
  });

  it("hides 'Sign out others' when this is the only session", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValue(okRes([{ ...SESSIONS[0] }]));
    renderIt();
    expect(await screen.findByText("This device")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out others" })).not.toBeInTheDocument();
  });

  it("toasts a load failure", async () => {
    vi.mocked(authClient.listSessions).mockResolvedValue(errRes("Unauthorized"));
    renderIt();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Unauthorized"));
  });
});
