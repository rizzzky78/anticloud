import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { addTag, removeTag } from "@/actions/tags";
import { FileTags } from "@/components/file-tags";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/tags", () => ({ addTag: vi.fn(), removeTag: vi.fn() }));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockResolvedValue(Response.json({ suggestions: [] }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

async function openAndType(user: ReturnType<typeof setup>["user"], text: string) {
  await user.click(screen.getByRole("button", { name: /Add Tag/ }));
  await user.type(await screen.findByPlaceholderText("Type a tag..."), text);
}

describe("<FileTags>", () => {
  it("renders tags with remove buttons for editors", () => {
    setup(<FileTags fileId="f1" initialTags={["finance", "q3"]} />);
    expect(screen.getByText("#finance")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove tag q3" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Add Tag/ })).toBeInTheDocument();
  });

  it("shows an empty state", () => {
    setup(<FileTags fileId="f1" initialTags={[]} />);
    expect(screen.getByText("No tags added yet")).toBeInTheDocument();
  });

  it.each([
    ["read-only files", { isReadOnly: true }],
    ["users without edit rights (viewers)", { canEdit: false }],
  ])("hides editing controls for %s", (_label, props) => {
    setup(<FileTags fileId="f1" initialTags={["finance"]} {...props} />);
    expect(screen.getByText("#finance")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("fetches lowercase autocomplete suggestions and adds a picked one", async () => {
    fetchMock.mockResolvedValue(Response.json({ suggestions: ["finance", "final"] }));
    vi.mocked(addTag).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<FileTags fileId="f1" initialTags={[]} />);
    expect(await (async () => {
      await user.click(screen.getByRole("button", { name: /Add Tag/ }));
      return screen.findByText("Type to search or create a tag");
    })()).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("Type a tag..."), "FIN");
    await user.click(await screen.findByRole("option", { name: "#finance" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/tags/autocomplete?q=fin");
    expect(addTag).toHaveBeenCalledWith({ fileId: "f1", value: "finance" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Tag "finance" added'));
    expect(screen.getByText("#finance")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Type a tag...")).not.toBeInTheDocument();
  });

  it("creates a new normalized tag from the input", async () => {
    const pending = deferred<never>();
    vi.mocked(addTag).mockReturnValue(pending.promise);
    const { user } = setup(<FileTags fileId="f1" initialTags={["a"]} />);
    await openAndType(user, " Budget_2026-Q1 ");
    await user.click(await screen.findByRole("option", { name: 'Create "#budget_2026-q1"' }));
    expect(addTag).toHaveBeenCalledWith({ fileId: "f1", value: "budget_2026-q1" });
    expect(screen.getByRole("button", { name: "Remove tag a" })).toBeDisabled();
    pending.resolve(ok({ success: true }) as never);
    expect(await screen.findByText("#budget_2026-q1")).toBeInTheDocument();
  });

  it("rejects invalid characters without calling the server", async () => {
    const { user } = setup(<FileTags fileId="f1" initialTags={[]} />);
    await openAndType(user, "no spaces!");
    await user.click(await screen.findByRole("option", { name: /^Create/ }));
    expect(toast.error).toHaveBeenCalledWith("Tags may only contain letters, numbers, hyphens and underscores");
    expect(addTag).not.toHaveBeenCalled();
  });

  it("refuses a duplicate tag", async () => {
    const { user } = setup(<FileTags fileId="f1" initialTags={["finance"]} />);
    await openAndType(user, "Finance");
    await user.click(await screen.findByRole("option", { name: 'Create "#finance"' }));
    expect(toast.error).toHaveBeenCalledWith("Tag is already added");
    expect(addTag).not.toHaveBeenCalled();
  });

  it("toasts a server error when adding", async () => {
    vi.mocked(addTag).mockResolvedValue(fail("FORBIDDEN", "You cannot edit this file"));
    const { user } = setup(<FileTags fileId="f1" initialTags={[]} />);
    await openAndType(user, "x");
    await user.click(await screen.findByRole("option", { name: 'Create "#x"' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot edit this file"));
    expect(screen.getByText("No tags added yet")).toBeInTheDocument();
  });

  it("removes a tag", async () => {
    vi.mocked(removeTag).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<FileTags fileId="f1" initialTags={["finance", "q3"]} />);
    await user.click(screen.getByRole("button", { name: "Remove tag finance" }));
    expect(removeTag).toHaveBeenCalledWith({ fileId: "f1", value: "finance" });
    await waitFor(() => expect(screen.queryByText("#finance")).not.toBeInTheDocument());
    expect(toast.success).toHaveBeenCalledWith('Tag "finance" removed');
  });

  it("keeps the tag when removal fails", async () => {
    vi.mocked(removeTag).mockResolvedValue(fail("READ_ONLY", "File is read-only"));
    const { user } = setup(<FileTags fileId="f1" initialTags={["finance"]} />);
    await user.click(screen.getByRole("button", { name: "Remove tag finance" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("File is read-only"));
    expect(screen.getByText("#finance")).toBeInTheDocument();
  });

  it("ignores a failing autocomplete request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const { user } = setup(<FileTags fileId="f1" initialTags={[]} />);
    await openAndType(user, "abc");
    expect(await screen.findByRole("option", { name: 'Create "#abc"' })).toBeInTheDocument();
  });

  it("syncs when initialTags change", () => {
    const { rerender } = setup(<FileTags fileId="f1" initialTags={["a"]} />);
    rerender(<FileTags fileId="f1" initialTags={["b"]} />);
    expect(screen.getByText("#b")).toBeInTheDocument();
    expect(screen.queryByText("#a")).not.toBeInTheDocument();
  });
});
