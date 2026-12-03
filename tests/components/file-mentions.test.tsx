import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { addMention, removeMention } from "@/actions/mentions";
import { searchUsers } from "@/actions/users";
import { FileMentions } from "@/components/file-mentions";
import { fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/mentions", () => ({ addMention: vi.fn(), removeMention: vi.fn() }));
vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));

const u = (id: string, name: string, username: string | null = null) => ({
  id,
  name,
  email: `${id}@example.com`,
  image: null,
  username,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
});

async function search(user: ReturnType<typeof setup>["user"], q: string) {
  await user.click(screen.getByRole("button", { name: "Add mention" }));
  await user.type(await screen.findByPlaceholderText("Search user by name/email..."), q);
}

describe("<FileMentions>", () => {
  it("lists mentioned users with username or email", () => {
    setup(<FileMentions fileId="f1" initialMentions={[u("u1", "Bob Builder", "bob"), u("u2", "Carol Chen")]} />);
    expect(screen.getByText("@bob")).toBeInTheDocument();
    expect(screen.getByText("u2@example.com")).toBeInTheDocument();
    expect(screen.getByText("BB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove mention for Carol Chen" })).toBeInTheDocument();
  });

  it("shows the empty state and the gate notice for mention-restricted files", () => {
    setup(<FileMentions fileId="f1" initialMentions={[]} isMentionRestricted />);
    expect(screen.getByText("No mentions added yet")).toBeInTheDocument();
    expect(screen.getByText(/Access to this file is gated/)).toBeInTheDocument();
  });

  it("hides management controls for users who cannot manage mentions", () => {
    setup(<FileMentions fileId="f1" initialMentions={[u("u1", "Bob")]} canManageMentions={false} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("searches people, excludes already-mentioned users and adds a mention", async () => {
    vi.mocked(searchUsers).mockResolvedValue(ok([u("u1", "Bob Builder"), u("u3", "Dana Doe", "dana")]) as never);
    vi.mocked(addMention).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<FileMentions fileId="f1" initialMentions={[u("u1", "Bob Builder")]} />);
    await user.click(screen.getByRole("button", { name: "Add mention" }));
    expect(await screen.findByText("Type to search a user")).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("Search user by name/email..."), " da ");
    const options = await screen.findAllByRole("option");
    expect(options).toHaveLength(1);
    expect(searchUsers).toHaveBeenLastCalledWith("da");
    await user.click(options[0]);
    expect(addMention).toHaveBeenCalledWith({ fileId: "f1", mentionedUserId: "u3" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Mentioned Dana Doe"));
    expect(screen.getByText("@dana")).toBeInTheDocument();
  });

  it("says when no users match", async () => {
    const { user } = setup(<FileMentions fileId="f1" initialMentions={[]} />);
    await search(user, "zz");
    expect(await screen.findByText("No users found")).toBeInTheDocument();
  });

  it("toasts a failed mention", async () => {
    vi.mocked(searchUsers).mockResolvedValue(ok([u("u3", "Dana Doe")]) as never);
    vi.mocked(addMention).mockResolvedValue(fail("FORBIDDEN", "Only the owner can mention users"));
    const { user } = setup(<FileMentions fileId="f1" initialMentions={[]} />);
    await search(user, "dana");
    await user.click(await screen.findByRole("option", { name: /Dana Doe/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only the owner can mention users"));
    expect(screen.getByText("No mentions added yet")).toBeInTheDocument();
  });

  it("removes a mention, and keeps it when removal fails", async () => {
    vi.mocked(removeMention)
      .mockResolvedValueOnce(fail("FORBIDDEN", "Not allowed"))
      .mockResolvedValueOnce(ok({ success: true }) as never);
    const { user } = setup(<FileMentions fileId="f1" initialMentions={[u("u1", "Bob Builder")]} />);
    await user.click(screen.getByRole("button", { name: "Remove mention for Bob Builder" }));
    expect(removeMention).toHaveBeenCalledWith({ fileId: "f1", mentionedUserId: "u1" });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Not allowed"));
    expect(screen.getByText("Bob Builder")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove mention for Bob Builder" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Removed mention for Bob Builder"));
    expect(screen.getByText("No mentions added yet")).toBeInTheDocument();
  });

  it("ignores a failing search", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(searchUsers).mockResolvedValue(fail("UNAUTHORIZED", "Authentication required"));
    const { user } = setup(<FileMentions fileId="f1" initialMentions={[]} />);
    await search(user, "ab");
    expect(await screen.findByText("No users found")).toBeInTheDocument();
  });
});
