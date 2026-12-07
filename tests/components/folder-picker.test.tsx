import { beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import { checkUploadTarget, listFolderTargets, type UploadTargetCheck } from "@/actions/folders";
import { FolderPicker, choicePath, type FolderChoice } from "@/components/folder-picker";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("@/actions/folders", () => ({ listFolderTargets: vi.fn(), checkUploadTarget: vi.fn() }));

const FOLDERS = ["/", "/Projects", "/Projects/Alpha", "/Projects/Alpha/Specs", "/Photos"];
const allowed = (over: Partial<UploadTargetCheck> = {}): UploadTargetCheck => ({
  path: "/",
  ok: true,
  message: null,
  willCreate: false,
  isolated: false,
  dedicatedTo: null,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listFolderTargets).mockResolvedValue(ok(FOLDERS) as never);
  vi.mocked(checkUploadTarget).mockResolvedValue(ok(allowed()) as never);
});

/** Controlled host, like the upload dialog. */
function renderPicker(initial: FolderChoice = { parent: "/", newName: null }, disabled = false) {
  const changes: FolderChoice[] = [];
  const validity: boolean[] = [];
  function Host() {
    const [value, setValue] = useState(initial);
    return (
      <>
        <label htmlFor="dest">Destination folder</label>
        <FolderPicker
          id="dest"
          value={value}
          disabled={disabled}
          onValidityChange={(v) => validity.push(v)}
          onChange={(v) => {
            changes.push(v);
            setValue(v);
          }}
        />
      </>
    );
  }
  return { ...setup(<Host />), changes, validity };
}
const trigger = () => screen.getByRole("combobox", { name: "Destination folder" });
const status = () => screen.getByRole("status");
const openCreate = async (user: ReturnType<typeof setup>["user"]) => {
  await user.click(trigger());
  await user.click(await screen.findByRole("button", { name: /^New folder in / }));
  return screen.getByPlaceholderText("Folder name");
};

describe("choicePath", () => {
  it.each<[FolderChoice, string]>([
    [{ parent: "/", newName: null }, "/"],
    [{ parent: "/Projects", newName: null }, "/Projects"],
    [{ parent: "/", newName: "New" }, "/New"],
    [{ parent: "/Projects", newName: "New" }, "/Projects/New"],
  ])("choicePath(%j) → %j", (choice, expected) => {
    expect(choicePath(choice)).toBe(expected);
  });
});

describe("<FolderPicker>", () => {
  describe("permission check", () => {
    it("checks the destination, then confirms it", async () => {
      const { validity } = renderPicker();
      expect(trigger()).toHaveTextContent("My Files");
      expect(status()).toHaveTextContent("Checking destination…");
      await waitFor(() => expect(status()).toHaveTextContent("You can upload here"));
      expect(checkUploadTarget).toHaveBeenCalledWith({ path: "/" });
      expect(validity).toEqual([false, true]);
    });

    it("shows isolation and dedication with the confirmation", async () => {
      vi.mocked(checkUploadTarget).mockResolvedValue(ok(allowed({ isolated: true, dedicatedTo: "Finance" })) as never);
      renderPicker({ parent: "/Projects", newName: null });
      await waitFor(() => expect(status()).toHaveTextContent("You can upload here· isolated· dedicated to Finance"));
    });

    it("explains why a destination is refused and keeps it invalid", async () => {
      vi.mocked(checkUploadTarget).mockResolvedValue(
        ok(allowed({ ok: false, message: "You can only view this folder" })) as never,
      );
      const { validity } = renderPicker({ parent: "/Photos", newName: null });
      await waitFor(() => expect(status()).toHaveTextContent("You can only view this folder"));
      expect(validity).toEqual([false, false]);
    });

    it("reports a failed check", async () => {
      vi.mocked(checkUploadTarget).mockResolvedValue(fail("INTERNAL", "boom") as never);
      const { validity } = renderPicker();
      await waitFor(() => expect(status()).toHaveTextContent("Couldn't verify this folder. Try again."));
      expect(validity).toEqual([false]);
    });

    it("ignores a stale result after the choice changes", async () => {
      const slow = deferred<unknown>();
      vi.mocked(checkUploadTarget)
        .mockReturnValueOnce(slow.promise as never)
        .mockResolvedValue(ok(allowed({ path: "/Photos" })) as never);
      const { user } = renderPicker();
      await waitFor(() => expect(checkUploadTarget).toHaveBeenCalledTimes(1));

      await user.click(trigger());
      await user.click(await screen.findByRole("option", { name: /Photos/ }));
      await waitFor(() => expect(checkUploadTarget).toHaveBeenLastCalledWith({ path: "/Photos" }));
      await waitFor(() => expect(status()).toHaveTextContent("You can upload here"));

      slow.resolve(ok(allowed({ ok: false, message: "stale refusal" })));
      await Promise.resolve();
      expect(status()).not.toHaveTextContent("stale refusal");
    });
  });

  describe("browsing", () => {
    it("lists folders with nesting hints and marks the current one", async () => {
      const { user } = renderPicker({ parent: "/Projects", newName: null });
      await user.click(trigger());
      const group = await screen.findByRole("group", { name: "Folders" });
      const options = within(group).getAllByRole("option");
      expect(options.map((o) => o.textContent)).toEqual([
        "My Files",
        "Projects",
        "Alpha/Projects",
        "Specs/Projects/Alpha",
        "Photos",
      ]);
      // CommandItem renders its own (hidden) check; the picker adds one to the current folder.
      const checks = options.map((o) => o.querySelectorAll("svg.lucide-check").length);
      expect(checks).toEqual([1, 2, 1, 1, 1]);
    });

    it("searches folders by path", async () => {
      const { user } = renderPicker();
      await user.click(trigger());
      await screen.findByRole("group", { name: "Folders" });
      await user.type(screen.getByPlaceholderText("Search folders…"), "alpha");
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual(["Alpha/Projects", "Specs/Projects/Alpha"]);

      await user.clear(screen.getByPlaceholderText("Search folders…"));
      await user.type(screen.getByPlaceholderText("Search folders…"), "zzz");
      expect(screen.getByText("No folder matches.")).toBeInTheDocument();
    });

    it("selects a folder and closes", async () => {
      const { user, changes } = renderPicker();
      await user.click(trigger());
      await user.click(await screen.findByRole("option", { name: /^Specs/ }));
      expect(changes.at(-1)).toEqual({ parent: "/Projects/Alpha/Specs", newName: null });
      await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
      expect(trigger()).toHaveTextContent("Specs/Projects/Alpha/Specs");
    });

    it("shows loading, then a load error", async () => {
      const list = deferred<unknown>();
      vi.mocked(listFolderTargets).mockReturnValue(list.promise as never);
      const { user } = renderPicker();
      await user.click(trigger());
      expect(await screen.findByText("Loading folders…")).toBeInTheDocument();
      list.resolve(fail("INTERNAL", "boom"));
      expect(await screen.findByText("Couldn't load folders.")).toBeInTheDocument();
    });

    it("refreshes the folder list each time it opens", async () => {
      const { user } = renderPicker();
      await waitFor(() => expect(listFolderTargets).toHaveBeenCalledTimes(1));
      await user.click(trigger());
      await screen.findByRole("group", { name: "Folders" });
      await waitFor(() => expect(listFolderTargets).toHaveBeenCalledTimes(2));
    });

    it("is disabled while uploading", () => {
      renderPicker(undefined, true);
      expect(trigger()).toBeDisabled();
    });
  });

  describe("new folder", () => {
    it("previews the path and creates it under the current folder", async () => {
      vi.mocked(checkUploadTarget).mockResolvedValue(ok(allowed({ willCreate: true })) as never);
      const { user, changes } = renderPicker({ parent: "/Projects", newName: null });
      const input = await openCreate(user);
      expect(screen.getByText("New folder in Projects")).toBeInTheDocument();
      expect(screen.getByText("Created as /Projects/… when the upload starts.")).toBeInTheDocument();

      await user.type(input, "  Reports ");
      expect(screen.getByText("Created as /Projects/Reports when the upload starts.")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Use this folder" }));

      expect(changes.at(-1)).toEqual({ parent: "/Projects", newName: "Reports" });
      expect(trigger()).toHaveTextContent("Reports/Projects/Reports · new");
      await waitFor(() => expect(checkUploadTarget).toHaveBeenLastCalledWith({ path: "/Projects", newName: "Reports" }));
      await waitFor(() => expect(status()).toHaveTextContent("New folder will be created"));
    });

    it.each([
      ["a slash", "a/b", "Folder names can't contain / or \\"],
      ["a backslash", "a\\b", "Folder names can't contain / or \\"],
      ["a dot name", "..", "That name isn't allowed"],
      ["a control character", "bad\u0007name", "Folder names can't contain control characters"],
      ["an existing sibling (any case)", "alpha", "A folder with this name already exists here — pick it from the list"],
    ])("rejects %s", async (_label, name, message) => {
      const { user } = renderPicker({ parent: "/Projects", newName: null });
      await screen.findByRole("status");
      await waitFor(() => expect(listFolderTargets).toHaveBeenCalled());
      const input = await openCreate(user);
      await user.type(input, name);
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByRole("button", { name: "Use this folder" })).toBeDisabled();
    });

    it("caps names at 128 characters", async () => {
      const { user } = renderPicker();
      const input = await openCreate(user);
      // The input stops at 128; the same limit is enforced on the server.
      expect(input).toHaveAttribute("maxLength", "128");
      await user.type(input, "x".repeat(128));
      expect(screen.getByRole("button", { name: "Use this folder" })).toBeEnabled();
    });

    it("requires a name without flagging the empty field as invalid", async () => {
      const { user } = renderPicker();
      const input = await openCreate(user);
      expect(screen.getByRole("button", { name: "Use this folder" })).toBeDisabled();
      expect(input).toHaveAttribute("aria-invalid", "false");
      await user.type(input, "   ");
      expect(screen.getByText("Enter a folder name")).toBeInTheDocument();
    });

    it("goes back to the folder list without choosing", async () => {
      const { user, changes } = renderPicker();
      await openCreate(user);
      await user.click(screen.getByRole("button", { name: "Back to folders" }));
      expect(await screen.findByPlaceholderText("Search folders…")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: /^New folder in / }));
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(await screen.findByPlaceholderText("Search folders…")).toBeInTheDocument();
      expect(changes).toEqual([]);
    });

    it("prefills the pending name and lets the user drop it", async () => {
      const { user, changes } = renderPicker({ parent: "/", newName: "Draft" });
      expect(trigger()).toHaveTextContent("Draft/Draft · new");
      const input = await openCreate(user);
      expect(input).toHaveValue("Draft");
      await user.keyboard("{Escape}");

      await user.click(screen.getByRole("button", { name: "Don't create" }));
      expect(changes.at(-1)).toEqual({ parent: "/", newName: null });
      expect(screen.queryByRole("button", { name: "Don't create" })).not.toBeInTheDocument();
      expect(trigger()).toHaveTextContent("My Files");
    });
  });
});
