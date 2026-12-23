import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import {
  deleteUserAccount,
  resetUserPassword,
  setUserDisabled,
  signOutUserEverywhere,
} from "@/actions/admin-users";
import { getUsers } from "@/actions/users";
import { AdminUserActions } from "@/components/admin-user-actions";
import { deferred, fail, ok, setup } from "../helpers/components-render";
import { routerMock } from "../helpers/next-runtime";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/admin-users", () => ({
  deleteUserAccount: vi.fn(),
  resetUserPassword: vi.fn(),
  setUserDisabled: vi.fn(),
  signOutUserEverywhere: vi.fn(),
}));

vi.mock("@/actions/users", () => ({ getUsers: vi.fn() }));

const active: React.ComponentProps<typeof AdminUserActions>["user"] = { id: "u-1", name: "Ana Lima", disabledAt: null };
const candidates = [
  { id: "u-2", name: "Bo Chen", email: "bo@example.com", disabledAt: null },
  { id: "u-3", name: "Cy Diaz", email: "cy@example.com", disabledAt: null },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getUsers).mockResolvedValue(ok({ users: candidates, nextCursor: null }) as never);
});

function renderActions(user = active) {
  return setup(<AdminUserActions user={user} />);
}

async function openMenu(u: ReturnType<typeof setup>["user"], name = "Ana Lima") {
  await u.click(screen.getByRole("button", { name: `Account actions for ${name}` }));
  return screen.findByRole("menu");
}

async function choose(u: ReturnType<typeof setup>["user"], item: string) {
  const menu = await openMenu(u);
  await u.click(within(menu).getByRole("menuitem", { name: item }));
}

describe("<AdminUserActions>", () => {
  it("labels the trigger with the user's name and lists the actions for an active account", async () => {
    const { user } = renderActions();
    const menu = await openMenu(user);
    expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent?.trim())).toEqual([
      "Reset password",
      "Sign out everywhere",
      "Disable account",
      "Delete account",
    ]);
  });

  it("offers Enable instead of Disable for a disabled account", async () => {
    const { user } = renderActions({ ...active, disabledAt: "2026-11-01T00:00:00.000Z" });
    const menu = await openMenu(user);
    expect(within(menu).getByRole("menuitem", { name: "Enable account" })).toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Disable account" })).not.toBeInTheDocument();
  });

  it("signs the user out everywhere straight from the menu", async () => {
    vi.mocked(signOutUserEverywhere).mockResolvedValue(ok({ revoked: 3 }) as never);
    const { user } = renderActions();
    await choose(user, "Sign out everywhere");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Ana Lima was signed out everywhere"));
    expect(signOutUserEverywhere).toHaveBeenCalledWith({ userId: "u-1" });
    expect(routerMock.refresh).toHaveBeenCalled();
  });

  it("disables the trigger while a menu action runs", async () => {
    const pending = deferred<Awaited<ReturnType<typeof signOutUserEverywhere>>>();
    vi.mocked(signOutUserEverywhere).mockReturnValue(pending.promise);
    const { user } = renderActions();
    await choose(user, "Sign out everywhere");
    await waitFor(() => expect(screen.getByRole("button", { name: "Account actions for Ana Lima" })).toBeDisabled());
    pending.resolve(ok({ revoked: 0 }) as never);
    await waitFor(() => expect(screen.getByRole("button", { name: "Account actions for Ana Lima" })).toBeEnabled());
  });

  it("toasts a failed sign-out without refreshing", async () => {
    vi.mocked(signOutUserEverywhere).mockResolvedValue(fail("FORBIDDEN", "You cannot manage this account"));
    const { user } = renderActions();
    await choose(user, "Sign out everywhere");
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot manage this account"));
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });

  it("re-enables a disabled account directly", async () => {
    vi.mocked(setUserDisabled).mockResolvedValue(ok(undefined) as never);
    const { user } = renderActions({ ...active, disabledAt: "2026-11-01T00:00:00.000Z" });
    await choose(user, "Enable account");
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Ana Lima can sign in again"));
    expect(setUserDisabled).toHaveBeenCalledWith({ userId: "u-1", disabled: false });
  });

  describe("reset password", () => {
    it("requires at least 12 characters and sends the new password", async () => {
      vi.mocked(resetUserPassword).mockResolvedValue(ok(undefined) as never);
      const { user } = renderActions();
      await choose(user, "Reset password");
      const dialog = await screen.findByRole("dialog", { name: "Reset password" });
      expect(dialog).toHaveTextContent("Set a new password for Ana Lima.");
      const input = within(dialog).getByLabelText("New password");
      const submit = within(dialog).getByRole("button", { name: "Reset password" });
      await user.type(input, "short-pass1");
      expect(submit).toBeDisabled();
      await user.type(input, "!");
      expect(submit).toBeEnabled();
      await user.click(submit);

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Password reset"));
      expect(resetUserPassword).toHaveBeenCalledWith({ userId: "u-1", password: "short-pass1!" });
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("clears the typed password after success", async () => {
      vi.mocked(resetUserPassword).mockResolvedValue(ok(undefined) as never);
      const { user } = renderActions();
      await choose(user, "Reset password");
      await user.type(await screen.findByLabelText("New password"), "a-strong-password");
      await user.click(screen.getByRole("button", { name: "Reset password" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await choose(user, "Reset password");
      expect(await screen.findByLabelText("New password")).toHaveValue("");
    });

    it("keeps the dialog open and toasts a policy error", async () => {
      vi.mocked(resetUserPassword).mockResolvedValue(fail("BAD_REQUEST", "Password is too common"));
      const { user } = renderActions();
      await choose(user, "Reset password");
      await user.type(await screen.findByLabelText("New password"), "password1234");
      await user.click(screen.getByRole("button", { name: "Reset password" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Password is too common"));
      expect(screen.getByRole("dialog", { name: "Reset password" })).toBeInTheDocument();
      expect(screen.getByLabelText("New password")).toHaveValue("password1234");
    });
  });

  describe("disable", () => {
    it("sends the optional reason", async () => {
      vi.mocked(setUserDisabled).mockResolvedValue(ok(undefined) as never);
      const { user } = renderActions();
      await choose(user, "Disable account");
      const dialog = await screen.findByRole("dialog", { name: "Disable Ana Lima?" });
      const reason = within(dialog).getByLabelText("Reason (optional)");
      expect(reason).toHaveAttribute("maxLength", "280");
      await user.type(reason, "Left the company");
      await user.click(within(dialog).getByRole("button", { name: "Disable account" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Ana Lima was disabled"));
      expect(setUserDisabled).toHaveBeenCalledWith({ userId: "u-1", disabled: true, reason: "Left the company" });
      expect(routerMock.refresh).toHaveBeenCalled();
    });

    it("omits a blank reason", async () => {
      vi.mocked(setUserDisabled).mockResolvedValue(ok(undefined) as never);
      const { user } = renderActions();
      await choose(user, "Disable account");
      const dialog = await screen.findByRole("dialog", { name: "Disable Ana Lima?" });
      await user.click(within(dialog).getByRole("button", { name: "Disable account" }));
      await waitFor(() =>
        expect(setUserDisabled).toHaveBeenCalledWith({ userId: "u-1", disabled: true, reason: undefined }),
      );
    });

    it("toasts when the server refuses (e.g. disabling the last superadmin)", async () => {
      vi.mocked(setUserDisabled).mockResolvedValue(fail("FORBIDDEN", "Cannot disable the last superadmin"));
      const { user } = renderActions();
      await choose(user, "Disable account");
      const dialog = await screen.findByRole("dialog", { name: "Disable Ana Lima?" });
      await user.click(within(dialog).getByRole("button", { name: "Disable account" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cannot disable the last superadmin"));
      expect(screen.getByRole("dialog", { name: "Disable Ana Lima?" })).toBeInTheDocument();
    });

    it("Cancel closes without calling the server", async () => {
      const { user } = renderActions();
      await choose(user, "Disable account");
      const dialog = await screen.findByRole("dialog", { name: "Disable Ana Lima?" });
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(setUserDisabled).not.toHaveBeenCalled();
    });
  });

  describe("delete", () => {
    it("defaults to keeping files unowned (transferToUserId null)", async () => {
      vi.mocked(deleteUserAccount).mockResolvedValue(ok(undefined) as never);
      const { user } = renderActions();
      await choose(user, "Delete account");
      const dialog = await screen.findByRole("dialog", { name: "Delete Ana Lima?" });
      expect(within(dialog).getByText("Files and folders stay unowned.")).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: "Delete account" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Ana Lima was deleted"));
      expect(deleteUserAccount).toHaveBeenCalledWith({ userId: "u-1", transferToUserId: null });
      expect(routerMock.refresh).toHaveBeenCalled();
    });

    it("lists other active accounts and sends the chosen one, even when a later search hides it", async () => {
      vi.mocked(getUsers).mockResolvedValue(
        ok({
          users: [
            { ...active, email: "ana@example.com" },
            ...candidates,
            { id: "u-4", name: "Di Off", email: "di@example.com", disabledAt: "2026-11-01T00:00:00.000Z" },
          ],
          nextCursor: null,
        }) as never,
      );
      vi.mocked(deleteUserAccount).mockResolvedValue(ok(undefined) as never);
      const { user } = renderActions();
      await choose(user, "Delete account");
      const dialog = await screen.findByRole("dialog", { name: "Delete Ana Lima?" });
      await within(dialog).findByRole("option", { name: /Cy Diaz/ });
      expect(within(dialog).getAllByRole("option").map((o) => o.textContent)).toEqual([
        "Nobody (keep as unowned)",
        "Bo Chen (bo@example.com)",
        "Cy Diaz (cy@example.com)",
      ]);
      await user.click(within(dialog).getByRole("option", { name: "Cy Diaz (cy@example.com)" }));
      vi.mocked(getUsers).mockResolvedValue(ok({ users: [candidates[0]], nextCursor: null }) as never);
      await user.type(within(dialog).getByPlaceholderText("Search name, email or username…"), "bo");
      await waitFor(() => expect(getUsers).toHaveBeenLastCalledWith({ q: "bo" }));
      await waitFor(() => expect(within(dialog).queryByRole("option", { name: /Cy Diaz/ })).not.toBeInTheDocument());
      expect(within(dialog).getByText("Everything goes to Cy Diaz (cy@example.com).")).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: "Delete account" }));
      await waitFor(() => expect(deleteUserAccount).toHaveBeenCalledWith({ userId: "u-1", transferToUserId: "u-3" }));
    });

    it("toasts a failed delete and keeps the dialog open", async () => {
      vi.mocked(deleteUserAccount).mockResolvedValue(fail("FORBIDDEN", "You cannot delete your own account"));
      const { user } = renderActions();
      await choose(user, "Delete account");
      const dialog = await screen.findByRole("dialog", { name: "Delete Ana Lima?" });
      await user.click(within(dialog).getByRole("button", { name: "Delete account" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot delete your own account"));
      expect(screen.getByRole("dialog", { name: "Delete Ana Lima?" })).toBeInTheDocument();
      expect(routerMock.refresh).not.toHaveBeenCalled();
    });
  });
});
