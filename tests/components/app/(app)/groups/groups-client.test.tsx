import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { searchUsers } from "@/actions/users";
import {
  addGroupMember,
  createGroup,
  deleteGroup,
  getGroup,
  removeGroupMember,
  setGroupManager,
  updateGroup,
  type GroupDetail,
  type GroupMemberItem,
  type GroupSummary,
} from "@/actions/groups";
import { GroupsClient } from "@/app/(app)/groups/groups-client";
import { deferred, fail, ok, setup } from "../../../../helpers/components-render";
import { routerMock } from "../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../helpers/components-sonner"));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({
  addGroupMember: vi.fn(),
  createGroup: vi.fn(),
  deleteGroup: vi.fn(),
  getGroup: vi.fn(),
  removeGroupMember: vi.fn(),
  setGroupManager: vi.fn(),
  updateGroup: vi.fn(),
}));

const ME = "u-me";

function member(over: Partial<GroupMemberItem> & { userId: string; name: string }): GroupMemberItem {
  return { username: null, email: `${over.userId}@example.com`, image: null, isManager: false, joinedAt: new Date().toISOString(), ...over };
}
function summary(over: Partial<GroupSummary> & { id: string; name: string }): GroupSummary {
  return { description: null, memberCount: 0, isMember: false, isManager: false, ...over };
}
function detail(s: GroupSummary, members: GroupMemberItem[], canManage: boolean): GroupDetail {
  return { ...s, members, memberCount: members.length, canManage };
}

const finance = summary({ id: "g1", name: "Finance", description: "Budget owners", memberCount: 2, isMember: true, isManager: true });
const ops = summary({ id: "g2", name: "Ops", memberCount: 1, isMember: true });
const legal = summary({ id: "g3", name: "Legal", memberCount: 1 });
const ana = member({ userId: ME, name: "Ana Lima", isManager: true, username: "ana" });
const bo = member({ userId: "u-bo", name: "Bo Chen" });

let details: Record<string, GroupDetail>;
beforeEach(() => {
  vi.clearAllMocks();
  details = {
    g1: detail(finance, [ana, bo], true),
    g2: detail(ops, [member({ userId: ME, name: "Ana Lima" })], false),
    g3: detail(legal, [member({ userId: "u-cy", name: "Cy Diaz" })], false),
  };
  vi.mocked(getGroup).mockImplementation(async (input: unknown) => {
    const { groupId } = input as { groupId: string };
    return details[groupId] ? ok(details[groupId]) : fail("NOT_FOUND", "Group not found");
  });
  vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
});

/** Renders the page; `router.refresh()` delivers the current `details` as a new first page. */
function renderGroups({ groups = [finance, ops, legal], isAdmin = false, cursor = null as string | null, query = "" } = {}) {
  const ui = (list: GroupSummary[]) => (
    <GroupsClient initialGroups={list} initialCursor={cursor} query={query} currentUserId={ME} isAdmin={isAdmin} />
  );
  const view = setup(ui(groups));
  routerMock.refresh.mockImplementation(() =>
    view.rerender(ui(Object.values(details).map(({ members: _m, canManage: _c, ...s }) => s))),
  );
  return view;
}
const groupButton = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

describe("<GroupsClient>", () => {
  describe("list", () => {
    it("shows each group with member count and my role, and selects the first", async () => {
      renderGroups();
      expect(screen.getByText("All groups (3)")).toBeInTheDocument();
      expect(groupButton("Finance")).toHaveTextContent("2 members");
      expect(groupButton("Finance")).toHaveTextContent("Manager");
      expect(groupButton("Ops")).toHaveTextContent("1 member");
      expect(groupButton("Ops")).toHaveTextContent("Member");
      expect(groupButton("Legal")).not.toHaveTextContent(/Member|Manager/);
      expect(groupButton("Finance")).toHaveAttribute("aria-current", "true");
      expect(await screen.findByText("Budget owners")).toBeInTheDocument();
      expect(getGroup).toHaveBeenCalledWith({ groupId: "g1" });
    });

    it("shows an empty state, with a hint only for admins", () => {
      const { unmount } = renderGroups({ groups: [], isAdmin: true });
      expect(screen.getByText("No groups yet")).toBeInTheDocument();
      expect(screen.getByText("Create one to share files with a team.")).toBeInTheDocument();
      expect(screen.getByText("Select a group to see its members.")).toBeInTheDocument();
      unmount();
      renderGroups({ groups: [] });
      expect(screen.queryByText("Create one to share files with a team.")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "New" })).not.toBeInTheDocument();
    });

    it("filters on the server, once typing stops", async () => {
      const { user } = renderGroups();
      await user.type(screen.getByRole("textbox", { name: "Filter groups" }), " leg ");
      await waitFor(() => expect(routerMock.replace).toHaveBeenCalledTimes(1));
      expect(routerMock.replace).toHaveBeenCalledWith("/files?q=leg", { scroll: false });
    });

    it("says when no group matches the filter", () => {
      renderGroups({ groups: [], isAdmin: true, query: "zzz" });
      expect(screen.getByRole("textbox", { name: "Filter groups" })).toHaveValue("zzz");
      expect(screen.getByText("No group matches the filter")).toBeInTheDocument();
      expect(screen.queryByText("Create one to share files with a team.")).not.toBeInTheDocument();
    });

    describe("paging", () => {
      afterEach(() => vi.unstubAllGlobals());

      it("appends the next page of the same filter", async () => {
        const fetchMock = vi.fn().mockResolvedValue(Response.json({ groups: [legal], nextCursor: null }));
        vi.stubGlobal("fetch", fetchMock);
        const { user } = renderGroups({ groups: [finance], cursor: "Finance", query: "a" });
        expect(screen.getByText("Matching groups (1+)")).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Load more groups" }));
        await waitFor(() => expect(groupButton("Legal")).toBeInTheDocument());
        expect(screen.getByText("Matching groups (2)")).toBeInTheDocument();
        expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/groups?q=a&cursor=Finance");
      });
    });

    it("loads another group's details when selected", async () => {
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(groupButton("Legal"));
      expect(await screen.findByText("Cy Diaz")).toBeInTheDocument();
      expect(groupButton("Legal")).toHaveAttribute("aria-current", "true");
    });

    it("shows a loading state, then toasts a failed load", async () => {
      const pending = deferred<Awaited<ReturnType<typeof getGroup>>>();
      vi.mocked(getGroup).mockReturnValueOnce(pending.promise);
      renderGroups();
      expect(screen.getByText("Loading group…")).toBeInTheDocument();
      pending.resolve(fail("FORBIDDEN", "You cannot view this group"));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot view this group"));
      expect(screen.queryByText("Loading group…")).not.toBeInTheDocument();
    });
  });

  describe("detail permissions", () => {
    it("a group manager can edit and manage other members, but not themself", async () => {
      renderGroups();
      await screen.findByText("Budget owners");
      expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
      expect(screen.getByRole("textbox", { name: "Search people to add" })).toBeInTheDocument();
      expect(screen.getByText("Members (2)")).toBeInTheDocument();
      expect(screen.getByText("@ana")).toBeInTheDocument();
      expect(screen.getByText("u-bo@example.com")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Make Bo Chen a manager" })).toHaveAttribute("aria-pressed", "false");
      expect(screen.getByRole("button", { name: "Remove Bo Chen from group" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Ana Lima/ })).not.toBeInTheDocument();
    });

    it("a plain member sees members and Leave only", async () => {
      const { user } = renderGroups();
      await user.click(groupButton("Ops"));
      await screen.findByText("Members (1)");
      expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
      expect(screen.queryByRole("textbox", { name: "Search people to add" })).not.toBeInTheDocument();
    });

    it("an admin outside the group can delete it but not leave", async () => {
      const { user } = renderGroups({ isAdmin: true });
      await user.click(groupButton("Legal"));
      await screen.findByText("Cy Diaz");
      expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Leave" })).not.toBeInTheDocument();
    });

    it("says when a group has no members", async () => {
      details.g3 = detail(legal, [], true);
      const { user } = renderGroups();
      await user.click(groupButton("Legal"));
      expect(await screen.findByText("This group has no members yet.")).toBeInTheDocument();
    });
  });

  describe("create and edit", () => {
    it("creates a group, refreshes the list and selects it", async () => {
      vi.mocked(createGroup).mockImplementation(async () => {
        details.g4 = detail(summary({ id: "g4", name: "Design", isMember: true, isManager: true }), [ana], true);
        return ok({ groupId: "g4" }) as never;
      });
      const { user } = renderGroups({ isAdmin: true });
      await user.click(screen.getByRole("button", { name: "New" }));
      const dialog = await screen.findByRole("dialog", { name: "New group" });
      const save = within(dialog).getByRole("button", { name: "Save" });
      await user.type(within(dialog).getByLabelText("Name"), " D");
      expect(save).toBeDisabled(); // needs 2+ characters after trimming
      await user.type(within(dialog).getByLabelText("Name"), "esign ");
      await user.type(within(dialog).getByLabelText("Description (optional)"), "UI and brand");
      await user.click(save);

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Group "Design" created'));
      expect(createGroup).toHaveBeenCalledWith({ name: " Design ", description: "UI and brand" });
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(await screen.findByText("All groups (4)")).toBeInTheDocument();
      await waitFor(() => expect(groupButton("Design")).toHaveAttribute("aria-current", "true"));
      expect(getGroup).toHaveBeenLastCalledWith({ groupId: "g4" });
    });

    it("keeps the dialog open on a create error", async () => {
      vi.mocked(createGroup).mockResolvedValue(fail("CONFLICT", "A group with this name already exists"));
      const { user } = renderGroups({ isAdmin: true });
      await user.click(screen.getByRole("button", { name: "New" }));
      const dialog = await screen.findByRole("dialog", { name: "New group" });
      await user.type(within(dialog).getByLabelText("Name"), "Finance");
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A group with this name already exists"));
      expect(screen.getByRole("dialog", { name: "New group" })).toBeInTheDocument();
    });

    it("edits the selected group with its values prefilled", async () => {
      vi.mocked(updateGroup).mockImplementation(async () => {
        details.g1 = { ...details.g1, name: "Finance & Tax", description: null };
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Edit" }));
      const dialog = await screen.findByRole("dialog", { name: "Edit group" });
      expect(within(dialog).getByLabelText("Name")).toHaveValue("Finance");
      expect(within(dialog).getByLabelText("Name")).toHaveAttribute("maxLength", "64");
      expect(within(dialog).getByLabelText("Description (optional)")).toHaveValue("Budget owners");
      await user.clear(within(dialog).getByLabelText("Name"));
      await user.type(within(dialog).getByLabelText("Name"), "Finance & Tax");
      await user.clear(within(dialog).getByLabelText("Description (optional)"));
      await user.click(within(dialog).getByRole("button", { name: "Save" }));

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Group updated"));
      expect(updateGroup).toHaveBeenCalledWith({ groupId: "g1", name: "Finance & Tax", description: "" });
      expect(await screen.findByRole("button", { name: /^Finance & Tax/ })).toBeInTheDocument();
    });

    it("Cancel closes the dialog", async () => {
      const { user } = renderGroups({ isAdmin: true });
      await user.click(screen.getByRole("button", { name: "New" }));
      const dialog = await screen.findByRole("dialog", { name: "New group" });
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(createGroup).not.toHaveBeenCalled();
    });
  });

  describe("delete", () => {
    it("deletes after confirmation, clears the selection and refreshes", async () => {
      vi.mocked(deleteGroup).mockImplementation(async () => {
        delete details.g1;
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups({ isAdmin: true });
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Delete" }));
      const dialog = await screen.findByRole("alertdialog", { name: "Delete group?" });
      expect(dialog).toHaveTextContent('"Finance" will be removed');
      await user.click(within(dialog).getByRole("button", { name: "Delete group" }));

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Group "Finance" deleted'));
      expect(deleteGroup).toHaveBeenCalledWith({ groupId: "g1" });
      expect(routerMock.refresh).toHaveBeenCalled();
      expect(await screen.findByText("Select a group to see its members.")).toBeInTheDocument();
      expect(screen.getByText("All groups (2)")).toBeInTheDocument();
    });

    it("toasts a delete failure", async () => {
      vi.mocked(deleteGroup).mockResolvedValue(fail("FORBIDDEN", "Only admins can delete groups"));
      const { user } = renderGroups({ isAdmin: true });
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Delete" }));
      await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete group" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only admins can delete groups"));
      expect(routerMock.refresh).not.toHaveBeenCalled();
    });
  });

  describe("members", () => {
    it("searches people after two characters, hiding existing members, and adds one", async () => {
      vi.mocked(searchUsers).mockResolvedValue(
        ok([
          { id: "u-bo", name: "Bo Chen", username: null, email: "u-bo@example.com", image: null },
          { id: "u-dee", name: "Dee Evans", username: "dee", email: "dee@example.com", image: null },
          { id: "u-eli", name: "Eli Fox", username: null, email: "eli@example.com", image: null },
        ]) as never,
      );
      vi.mocked(addGroupMember).mockImplementation(async () => {
        details.g1 = { ...details.g1, members: [...details.g1.members, member({ userId: "u-dee", name: "Dee Evans", username: "dee" })] };
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      const input = screen.getByRole("textbox", { name: "Search people to add" });
      await user.type(input, "d");
      expect(searchUsers).not.toHaveBeenCalled();
      await user.type(input, "e");
      const hit = await screen.findByRole("button", { name: /Dee Evans/ });
      expect(searchUsers).toHaveBeenCalledWith("de");
      expect(hit).toHaveTextContent("@dee");
      expect(screen.getByRole("button", { name: /Eli Fox/ })).toHaveTextContent("eli@example.com");
      expect(screen.queryByRole("button", { name: /^BC\s*Bo Chen/ })).not.toBeInTheDocument();

      await user.click(hit);
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Dee Evans added"));
      expect(addGroupMember).toHaveBeenCalledWith({ groupId: "g1", userId: "u-dee" });
      expect(input).toHaveValue("");
      expect(await screen.findByText("Members (3)")).toBeInTheDocument();
      expect(routerMock.refresh).toHaveBeenCalled();
    });

    it("clears results when a later search fails", async () => {
      vi.mocked(searchUsers).mockResolvedValueOnce(
        ok([{ id: "u-dee", name: "Dee Evans", username: null, email: "dee@example.com", image: null }]) as never,
      );
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      const input = screen.getByRole("textbox", { name: "Search people to add" });
      await user.type(input, "de");
      expect(await screen.findByRole("button", { name: /Dee Evans/ })).toBeInTheDocument();
      vi.mocked(searchUsers).mockResolvedValueOnce(fail("RATE_LIMITED", "Slow down"));
      await user.type(input, "x");
      await waitFor(() => expect(searchUsers).toHaveBeenLastCalledWith("dex"));
      await waitFor(() => expect(screen.queryByRole("button", { name: /Dee Evans/ })).not.toBeInTheDocument());
    });

    it("toasts when adding fails", async () => {
      vi.mocked(searchUsers).mockResolvedValue(ok([{ id: "u-dee", name: "Dee Evans", username: null, email: "dee@example.com", image: null }]) as never);
      vi.mocked(addGroupMember).mockResolvedValue(fail("CONFLICT", "Already a member"));
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.type(screen.getByRole("textbox", { name: "Search people to add" }), "dee");
      await user.click(await screen.findByRole("button", { name: /Dee Evans/ }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Already a member"));
    });

    it("promotes and demotes managers", async () => {
      vi.mocked(setGroupManager).mockImplementation(async (input: unknown) => {
        const { userId, isManager } = input as { userId: string; isManager: boolean };
        details.g1 = { ...details.g1, members: details.g1.members.map((m) => (m.userId === userId ? { ...m, isManager } : m)) };
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Make Bo Chen a manager" }));
      await waitFor(() => expect(setGroupManager).toHaveBeenCalledWith({ groupId: "g1", userId: "u-bo", isManager: true }));
      const demote = await screen.findByRole("button", { name: "Remove manager rights from Bo Chen" });
      expect(demote).toHaveAttribute("aria-pressed", "true");
      await user.click(demote);
      await waitFor(() => expect(setGroupManager).toHaveBeenLastCalledWith({ groupId: "g1", userId: "u-bo", isManager: false }));
    });

    it("toasts when changing manager rights fails", async () => {
      vi.mocked(setGroupManager).mockResolvedValue(fail("FORBIDDEN", "A group needs at least one manager"));
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Make Bo Chen a manager" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("A group needs at least one manager"));
    });

    it("removes another member", async () => {
      vi.mocked(removeGroupMember).mockImplementation(async () => {
        details.g1 = { ...details.g1, members: [ana] };
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Remove Bo Chen from group" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Bo Chen removed"));
      expect(removeGroupMember).toHaveBeenCalledWith({ groupId: "g1", userId: "u-bo" });
      expect(await screen.findByText("Members (1)")).toBeInTheDocument();
    });

    it("leaving a group I only belong to clears the selection", async () => {
      vi.mocked(removeGroupMember).mockImplementation(async () => {
        details.g2 = { ...details.g2, members: [], isMember: false };
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups();
      await user.click(groupButton("Ops"));
      await screen.findByText("Members (1)");
      await user.click(screen.getByRole("button", { name: "Leave" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('You left "Ops"'));
      expect(removeGroupMember).toHaveBeenCalledWith({ groupId: "g2", userId: ME });
      expect(await screen.findByText("Select a group to see its members.")).toBeInTheDocument();
    });

    it("leaving a group I manage keeps it open (reloaded)", async () => {
      vi.mocked(removeGroupMember).mockImplementation(async () => {
        details.g1 = { ...details.g1, members: [bo], isMember: false };
        return ok({ success: true }) as never;
      });
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Leave" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('You left "Finance"'));
      expect(await screen.findByText("Members (1)")).toBeInTheDocument();
      expect(screen.getByText("Budget owners")).toBeInTheDocument();
    });

    it("toasts when leaving fails", async () => {
      vi.mocked(removeGroupMember).mockResolvedValue(fail("FORBIDDEN", "The last manager cannot leave"));
      const { user } = renderGroups();
      await screen.findByText("Budget owners");
      await user.click(screen.getByRole("button", { name: "Leave" }));
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("The last manager cannot leave"));
    });
  });
});
