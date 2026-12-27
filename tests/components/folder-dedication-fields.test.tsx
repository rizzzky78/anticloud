import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import { searchUsers } from "@/actions/users";
import { listGroups } from "@/actions/groups";
import {
  EMPTY_DEDICATION,
  FolderDedicationFields,
  dedicationPayload,
  type DedicationValue,
} from "@/components/folder-dedication-fields";
import { fail, ok, setup } from "../helpers/components-render";

vi.mock("@/actions/users", () => ({ searchUsers: vi.fn() }));
vi.mock("@/actions/groups", () => ({ listGroups: vi.fn() }));

const GROUPS = [
  { id: "g1", name: "Finance", description: null, memberCount: 1, isMember: true, isManager: false },
  { id: "g2", name: "Design team", description: null, memberCount: 4, isMember: false, isManager: false },
];
const USERS = [
  { id: "u1", name: "Bob Builder", username: "bob", email: "bob@example.test" },
  { id: "u2", name: "Carol", username: null, email: "carol@example.test" },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listGroups).mockResolvedValue(ok(GROUPS) as never);
  vi.mocked(searchUsers).mockResolvedValue(ok(USERS) as never);
});

/** Controlled host, like the folder toolbar; `changes` records every onChange. */
function renderFields(initial: Partial<DedicationValue> = {}, disabled = false) {
  const changes: DedicationValue[] = [];
  function Host() {
    const [value, setValue] = useState<DedicationValue>({ ...EMPTY_DEDICATION, ...initial });
    return (
      <FolderDedicationFields
        value={value}
        disabled={disabled}
        onChange={(v) => {
          changes.push(v);
          setValue(v);
        }}
      />
    );
  }
  return { ...setup(<Host />), changes };
}
const picker = () => screen.getByRole("combobox", { name: "Dedicated to" });
const listbox = () => screen.findByRole("listbox");

describe("dedicationPayload / EMPTY_DEDICATION", () => {
  it("defaults to no target, Editor access and no isolation", () => {
    expect(EMPTY_DEDICATION).toEqual({ target: null, role: "EDITOR", isolated: false });
  });

  it("sends only the target type and id", () => {
    expect(dedicationPayload({ target: { type: "group", id: "g1", name: "Finance" }, role: "ADMIN", isolated: true })).toEqual({
      target: { type: "group", id: "g1" },
      role: "ADMIN",
      isolated: true,
    });
    expect(dedicationPayload(EMPTY_DEDICATION)).toEqual({ target: null, role: "EDITOR", isolated: false });
  });
});

describe("<FolderDedicationFields>", () => {
  it("starts undedicated: no access level, no remove button, isolation off", () => {
    renderFields();
    expect(picker()).toHaveTextContent("Not dedicated — choose a person or group");
    expect(screen.queryByLabelText("Their access")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove dedication" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /Isolate this folder/ })).not.toBeChecked();
    expect(screen.getByText(/Only you, the dedicated person or group, people this folder/)).toBeInTheDocument();
    expect(listGroups).not.toHaveBeenCalled();
  });

  it("loads groups once when opened, with member counts", async () => {
    const { user } = renderFields();
    await user.click(picker());
    const list = await listbox();
    expect(await within(list).findByText("Finance")).toBeInTheDocument();
    expect(within(list).getByText("1 member")).toBeInTheDocument();
    expect(within(list).getByText("4 members")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await user.click(picker());
    await screen.findByRole("listbox");
    expect(listGroups).toHaveBeenCalledTimes(1);
  });

  it("asks for 2+ characters to find people when there are no groups to show", async () => {
    vi.mocked(listGroups).mockResolvedValue(ok([]) as never);
    const { user } = renderFields();
    await user.click(picker());
    expect(await screen.findByText("Type at least 2 characters to find people.")).toBeInTheDocument();
  });

  it("filters groups locally and only searches people from 2 characters, debounced", async () => {
    const { user } = renderFields();
    await user.click(picker());
    const input = await screen.findByPlaceholderText("Search people or groups…");
    await screen.findByText("Design team");

    await user.type(input, "d");
    expect(screen.getByText("Design team")).toBeInTheDocument();
    expect(screen.queryByText("Finance")).not.toBeInTheDocument();
    expect(searchUsers).not.toHaveBeenCalled();

    await user.type(input, "e");
    await waitFor(() => expect(searchUsers).toHaveBeenCalledWith("de"));
    expect(searchUsers).toHaveBeenCalledTimes(1);
  });

  it("picks a person, shows @username or the email, then offers the access level", async () => {
    const { user, changes } = renderFields();
    await user.click(picker());
    await user.type(await screen.findByPlaceholderText("Search people or groups…"), "  bo ");
    await waitFor(() => expect(searchUsers).toHaveBeenCalledWith("bo"));
    const people = await screen.findByRole("group", { name: "People" });
    expect(within(people).getByText("@bob")).toBeInTheDocument();
    expect(within(people).getByText("carol@example.test")).toBeInTheDocument();

    await user.click(within(people).getByRole("option", { name: /Bob Builder/ }));
    expect(changes.at(-1)).toEqual({ target: { type: "user", id: "u1", name: "Bob Builder" }, role: "EDITOR", isolated: false });
    await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
    expect(picker()).toHaveTextContent("Bob Builder");
    expect(screen.getByRole("combobox", { name: "Their access" })).toHaveTextContent("Editor");
    expect(screen.getByText("Can also upload, replace and create subfolders. Only the folder owner and superadmins can change these settings.")).toBeInTheDocument();
    expect(screen.getByText(/Only you, Bob Builder, people this folder/)).toBeInTheDocument();
  });

  it("picks a group", async () => {
    const { user, changes } = renderFields();
    await user.click(picker());
    await user.click(await screen.findByRole("option", { name: /Design team/ }));
    expect(changes.at(-1)!.target).toEqual({ type: "group", id: "g2", name: "Design team" });
    expect(picker()).toHaveTextContent("Design team");
  });

  it("says No matches when neither people nor groups match", async () => {
    vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
    const { user } = renderFields();
    await user.click(picker());
    await user.type(await screen.findByPlaceholderText("Search people or groups…"), "zz");
    expect(await screen.findByText("No matches.")).toBeInTheDocument();
  });

  it("treats a failed people search or group list as no results", async () => {
    vi.mocked(listGroups).mockResolvedValue(fail("INTERNAL", "boom") as never);
    vi.mocked(searchUsers).mockResolvedValue(fail("INTERNAL", "boom") as never);
    const { user } = renderFields();
    await user.click(picker());
    await user.type(await screen.findByPlaceholderText("Search people or groups…"), "bob");
    expect(await screen.findByText("No matches.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "People" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Groups" })).not.toBeInTheDocument();
  });

  it("changes the access level with a matching hint", async () => {
    const { user, changes } = renderFields({ target: { type: "user", id: "u1", name: "Bob Builder" } });
    await user.click(screen.getByRole("combobox", { name: "Their access" }));
    await user.click(await screen.findByRole("option", { name: "Manager" }));
    expect(changes.at(-1)!.role).toBe("ADMIN");
    expect(screen.getByText("Can also rename, move, delete and share. Only the folder owner and superadmins can change these settings.")).toBeInTheDocument();

    await user.click(screen.getByRole("combobox", { name: "Their access" }));
    await user.click(await screen.findByRole("option", { name: "Viewer" }));
    expect(screen.getByText("Can open and download files. Only the folder owner and superadmins can change these settings.")).toBeInTheDocument();
  });

  it("removes the dedication, keeping the other settings", async () => {
    const { user, changes } = renderFields({ target: { type: "group", id: "g1", name: "Finance" }, role: "VIEWER", isolated: true });
    await user.click(screen.getByRole("button", { name: "Remove dedication" }));
    expect(changes.at(-1)).toEqual({ target: null, role: "VIEWER", isolated: true });
    expect(picker()).toHaveTextContent("Not dedicated");
    expect(screen.queryByLabelText("Their access")).not.toBeInTheDocument();
  });

  it("toggles isolation", async () => {
    const { user, changes } = renderFields();
    await user.click(screen.getByRole("switch", { name: /Isolate this folder/ }));
    expect(changes.at(-1)!.isolated).toBe(true);
    expect(screen.getByRole("switch", { name: /Isolate this folder/ })).toBeChecked();
  });

  it("disables every control while saving", () => {
    renderFields({ target: { type: "user", id: "u1", name: "Bob Builder" } }, true);
    expect(picker()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove dedication" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Their access" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: /Isolate this folder/ })).toBeDisabled();
  });
});
