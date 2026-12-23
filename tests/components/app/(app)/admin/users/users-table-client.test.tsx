import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { setSystemRole } from "@/actions/roles";
import { getUsers, setUserQuota } from "@/actions/users";
import { UsersTableClient } from "@/app/(app)/admin/users/users-table-client";
import { formatDate } from "@/lib/format";
import { comboboxShowing, deferred, fail, ok, setup } from "../../../../../helpers/components-render";
import { routerMock } from "../../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../../helpers/components-sonner"));
vi.mock("@/actions/roles", () => ({ setSystemRole: vi.fn() }));
vi.mock("@/actions/users", () => ({ getUsers: vi.fn(), setUserQuota: vi.fn() }));
vi.mock("@/actions/admin-users", () => ({
  createUserAccount: vi.fn(),
  deleteUserAccount: vi.fn(),
  resetUserPassword: vi.fn(),
  setUserDisabled: vi.fn(),
  signOutUserEverywhere: vi.fn(),
}));

beforeEach(() => vi.clearAllMocks());

const MIB = 1024 * 1024;
type UserItem = React.ComponentProps<typeof UsersTableClient>["initialUsers"][number];
function u(over: Partial<UserItem> & { id: string; name: string }): UserItem {
  return {
    email: `${over.id}@example.com`,
    image: null,
    username: null,
    role: "VIEWER",
    createdAt: "2026-01-10T00:00:00.000Z",
    storageUsed: String(5 * MIB),
    storageQuotaSetting: null,
    storageQuotaEffective: String(1024 * MIB),
    disabledAt: null,
    disabledReason: null,
    twoFactorEnabled: false,
    ...over,
  };
}

const root = u({ id: "u-root", name: "Root Admin", role: "SUPERADMIN", storageQuotaEffective: null });
const admin = u({ id: "u-admin", name: "Ada Admin", role: "ADMIN", username: "ada" });
const viewer = u({ id: "u-view", name: "Vic Viewer", twoFactorEnabled: true });
const guest = u({ id: "u-guest", name: "Gus Guest", role: "GUEST", disabledAt: "2026-11-01T00:00:00.000Z", disabledReason: "Left" });
const all = [root, admin, viewer, guest];

function renderTable(currentUserRole: "SUPERADMIN" | "ADMIN", currentUserId: string, users = all) {
  return setup(<UsersTableClient initialUsers={users} currentUserRole={currentUserRole} currentUserId={currentUserId} />);
}
const rowFor = (name: string) => screen.getAllByText(name)[0].closest("tr")!;

async function pickRole(user: ReturnType<typeof setup>["user"], name: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: `Role for ${name}` }));
  await user.click(screen.getByRole("option", { name: option }));
}

describe("<UsersTableClient>", () => {
  it("lists users with role badges, status badges, storage and registration", () => {
    renderTable("SUPERADMIN", "u-root");
    const r = rowFor("Root Admin");
    expect(r).toHaveTextContent("You");
    expect(r).toHaveTextContent("Superadmin");
    expect(r).toHaveTextContent("5 MB / ∞");
    const a = rowFor("Ada Admin");
    expect(a).toHaveTextContent("@ada");
    expect(a).toHaveTextContent("5 MB / 1 GB");
    expect(a).toHaveTextContent(formatDate("2026-01-10T00:00:00.000Z"));
    expect(rowFor("Vic Viewer")).toHaveTextContent("2FA");
    const g = rowFor("Gus Guest");
    expect(within(g).getByText("Disabled")).toHaveAttribute("title", "Left");
    expect(g).toHaveTextContent("—"); // no username
  });

  describe("search", () => {
    const table = (query: string, users = all) => (
      <UsersTableClient initialUsers={users} query={query} currentUserRole="SUPERADMIN" currentUserId="u-root" />
    );

    it("runs on the server once typing stops, and clears", async () => {
      const { user, rerender } = setup(table(""));
      const search = screen.getByRole("textbox", { name: "Search users" });
      await user.type(search, "a&b ");
      await waitFor(() => expect(routerMock.replace).toHaveBeenCalledTimes(1));
      expect(routerMock.replace).toHaveBeenLastCalledWith("/files?q=a%26b", { scroll: false });
      rerender(table("a&b", []));
      expect(search).toHaveValue("a&b "); // the answer never rewrites what was typed
      expect(screen.getByText("No users found matching your search.")).toBeInTheDocument();
      await user.clear(search);
      await waitFor(() => expect(routerMock.replace).toHaveBeenLastCalledWith("/files", { scroll: false }));
    });

    it("follows a query changed by navigation", () => {
      const { rerender } = setup(table("ada", [admin]));
      rerender(table(""));
      expect(screen.getByRole("textbox", { name: "Search users" })).toHaveValue("");
    });
  });

  describe("paging", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("appends the next page and drops it when the search changes", async () => {
      const fetchMock = vi.fn().mockResolvedValue(Response.json({ users: [viewer], nextCursor: null }));
      vi.stubGlobal("fetch", fetchMock);
      const table = (query: string, users: UserItem[], cursor: string | null) => (
        <UsersTableClient initialUsers={users} initialCursor={cursor} query={query} currentUserRole="SUPERADMIN" currentUserId="u-root" />
      );
      const { user, rerender } = setup(table("", [root], "c1"));
      await user.click(screen.getByRole("button", { name: "Load more users" }));
      await waitFor(() => expect(rowFor("Vic Viewer")).toBeInTheDocument());
      expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/admin/users?cursor=c1");

      rerender(table("ada", [admin], null));
      expect(screen.queryByText("Vic Viewer")).not.toBeInTheDocument();
      expect(rowFor("Ada Admin")).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("role permissions", () => {
    it("never lets you edit your own role", () => {
      renderTable("SUPERADMIN", "u-root");
      expect(screen.queryByRole("combobox", { name: "Role for Root Admin" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Account actions for Root Admin" })).not.toBeInTheDocument();
    });

    it("an ADMIN cannot touch a SUPERADMIN, nor grant SUPERADMIN", async () => {
      const { user } = renderTable("ADMIN", "u-admin");
      expect(within(rowFor("Root Admin")).getByText("Locked")).toBeInTheDocument();
      expect(screen.queryByRole("combobox", { name: "Role for Root Admin" })).not.toBeInTheDocument();
      // Nor its quota.
      expect(screen.queryByRole("button", { name: "Set storage quota for Root Admin" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("combobox", { name: "Role for Vic Viewer" }));
      expect(screen.getByRole("option", { name: "Superadmin" })).toHaveAttribute("data-disabled");
      expect(screen.getByRole("option", { name: "Admin" })).not.toHaveAttribute("data-disabled");
    });

    it("a SUPERADMIN can manage everyone else, including granting SUPERADMIN", async () => {
      const { user } = renderTable("SUPERADMIN", "u-root");
      for (const name of ["Ada Admin", "Vic Viewer", "Gus Guest"]) {
        expect(screen.getByRole("combobox", { name: `Role for ${name}` })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: `Account actions for ${name}` })).toBeInTheDocument();
      }
      await user.click(screen.getByRole("combobox", { name: "Role for Vic Viewer" }));
      expect(screen.getByRole("option", { name: "Superadmin" })).not.toHaveAttribute("data-disabled");
    });

    it("offers only active other users as file-transfer targets on delete", async () => {
      vi.mocked(getUsers).mockResolvedValue(ok({ users: all, nextCursor: null }) as never);
      const { user } = renderTable("SUPERADMIN", "u-root");
      await user.click(screen.getByRole("button", { name: "Account actions for Ada Admin" }));
      await user.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Delete account" }));
      const dialog = await screen.findByRole("dialog", { name: "Delete Ada Admin?" });
      await within(dialog).findByRole("option", { name: /Root Admin/ });
      expect(within(dialog).getAllByRole("option").map((o) => o.textContent)).toEqual([
        "Nobody (keep as unowned)",
        "Root Admin (u-root@example.com)",
        "Vic Viewer (u-view@example.com)",
      ]);
    });
  });

  describe("role change", () => {
    it("asks for confirmation and applies the new role", async () => {
      vi.mocked(setSystemRole).mockResolvedValue(ok({ success: true }) as never);
      const { user } = renderTable("SUPERADMIN", "u-root");
      await pickRole(user, "Vic Viewer", "Admin");
      const dialog = await screen.findByRole("alertdialog", { name: "Confirm Role Change" });
      expect(dialog).toHaveTextContent("Are you sure you want to change Vic Viewer's role from VIEWER to ADMIN?");
      expect(setSystemRole).not.toHaveBeenCalled();
      await user.click(within(dialog).getByRole("button", { name: "Confirm Change" }));

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Successfully updated Vic Viewer's role to ADMIN"));
      expect(setSystemRole).toHaveBeenCalledWith({ userId: "u-view", newRole: "ADMIN" });
      expect(routerMock.refresh).toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(within(rowFor("Vic Viewer")).getAllByText("Admin").length).toBeGreaterThan(0);
    });

    it("ignores picking the current role", async () => {
      const { user } = renderTable("SUPERADMIN", "u-root");
      await pickRole(user, "Vic Viewer", "Viewer");
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    it("shows the original role again after Cancel", async () => {
      const { user } = renderTable("SUPERADMIN", "u-root");
      await pickRole(user, "Vic Viewer", "Guest");
      const dialog = await screen.findByRole("alertdialog");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(setSystemRole).not.toHaveBeenCalled();
      expect(screen.getByRole("combobox", { name: "Role for Vic Viewer" })).toHaveTextContent("Viewer");
    });

    it("shows the original role again and toasts when the change fails", async () => {
      vi.mocked(setSystemRole).mockResolvedValue(fail("FORBIDDEN", "Cannot demote the last superadmin"));
      const { user } = renderTable("SUPERADMIN", "u-root");
      await pickRole(user, "Ada Admin", "Viewer");
      await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Confirm Change" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Cannot demote the last superadmin"));
      expect(routerMock.refresh).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(screen.getByRole("combobox", { name: "Role for Ada Admin" })).toHaveTextContent("Admin");
    });

    it("disables role selects while the change is saved", async () => {
      const pending = deferred<Awaited<ReturnType<typeof setSystemRole>>>();
      vi.mocked(setSystemRole).mockReturnValue(pending.promise);
      const { user } = renderTable("SUPERADMIN", "u-root");
      await pickRole(user, "Vic Viewer", "Admin");
      await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Confirm Change" }));
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Role for Gus Guest" })).toBeDisabled());
      pending.resolve(ok({ success: true }) as never);
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Role for Gus Guest" })).toBeEnabled());
    });
  });

  describe("storage quota", () => {
    async function openQuota(user: ReturnType<typeof setup>["user"], name: string) {
      await user.click(screen.getAllByRole("button", { name: `Set storage quota for ${name}` })[0]);
      return screen.findByRole("dialog", { name: "Storage quota" });
    }

    it("prefills from the current setting", async () => {
      const users = [
        root,
        u({ id: "a", name: "Default User" }),
        u({ id: "b", name: "Unlimited User", storageQuotaSetting: "0" }),
        u({ id: "c", name: "Custom User", storageQuotaSetting: String(250 * MIB) }),
      ];
      const { user } = renderTable("SUPERADMIN", "u-root", users);
      let dialog = await openQuota(user, "Default User");
      expect(dialog).toHaveTextContent("Default User uses 5 MB");
      expect(comboboxShowing("Deployment default", dialog)).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

      dialog = await openQuota(user, "Unlimited User");
      expect(comboboxShowing("Unlimited", dialog)).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

      dialog = await openQuota(user, "Custom User");
      expect(comboboxShowing("Custom limit", dialog)).toBeInTheDocument();
      expect(within(dialog).getByLabelText("Limit (MB)")).toHaveValue(250);
    });

    it.each([
      ["Deployment default", null],
      ["Unlimited", 0],
    ])("saves %s", async (option, quotaMb) => {
      vi.mocked(setUserQuota).mockResolvedValue(ok({ success: true }) as never);
      const { user } = renderTable("SUPERADMIN", "u-root", [root, u({ id: "c", name: "Cara", storageQuotaSetting: String(10 * MIB) })]);
      const dialog = await openQuota(user, "Cara");
      await user.click(comboboxShowing("Custom limit", dialog));
      await user.click(screen.getByRole("option", { name: option }));
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Quota updated for Cara"));
      expect(setUserQuota).toHaveBeenCalledWith({ userId: "c", quotaMb });
      expect(routerMock.refresh).toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });

    it("saves a custom limit in MB", async () => {
      vi.mocked(setUserQuota).mockResolvedValue(ok({ success: true }) as never);
      const { user } = renderTable("SUPERADMIN", "u-root");
      const dialog = await openQuota(user, "Vic Viewer");
      await user.click(comboboxShowing("Deployment default", dialog));
      await user.click(screen.getByRole("option", { name: "Custom limit" }));
      await user.type(within(dialog).getByLabelText("Limit (MB)"), "512");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(setUserQuota).toHaveBeenCalledWith({ userId: "u-view", quotaMb: 512 }));
    });

    it.each([["0"], ["1.5"], [""]])("rejects a custom limit of %j", async (value) => {
      const { user } = renderTable("SUPERADMIN", "u-root");
      const dialog = await openQuota(user, "Vic Viewer");
      await user.click(comboboxShowing("Deployment default", dialog));
      await user.click(screen.getByRole("option", { name: "Custom limit" }));
      if (value) await user.type(within(dialog).getByLabelText("Limit (MB)"), value);
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(toast.error).toHaveBeenCalledWith("Enter a quota of at least 1 MB");
      expect(setUserQuota).not.toHaveBeenCalled();
      expect(screen.getByRole("dialog", { name: "Storage quota" })).toBeInTheDocument();
    });

    it("toasts a server error and keeps the dialog", async () => {
      vi.mocked(setUserQuota).mockResolvedValue(fail("FORBIDDEN", "Only superadmins can change this quota"));
      const { user } = renderTable("ADMIN", "u-admin");
      const dialog = await openQuota(user, "Vic Viewer");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only superadmins can change this quota"));
      expect(screen.getByRole("dialog", { name: "Storage quota" })).toBeInTheDocument();
    });

    it("shows a spinner while saving", async () => {
      const pending = deferred<Awaited<ReturnType<typeof setUserQuota>>>();
      vi.mocked(setUserQuota).mockReturnValue(pending.promise);
      const { user } = renderTable("SUPERADMIN", "u-root");
      const dialog = await openQuota(user, "Vic Viewer");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
      expect(within(dialog).queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
      pending.resolve(ok({ success: true }) as never);
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    });
  });

  it("offers user creation, with Superadmin only for superadmins", async () => {
    const { user } = renderTable("ADMIN", "u-admin");
    await user.click(screen.getByRole("button", { name: "Add user" }));
    const dialog = await screen.findByRole("dialog", { name: "Add user" });
    await user.click(comboboxShowing("Viewer", dialog));
    expect(screen.queryByRole("option", { name: "Superadmin" })).not.toBeInTheDocument();
  });
});
