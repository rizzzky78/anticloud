import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { getCurrentNote, getNoteHistory, saveNote, type NoteSnapshot } from "@/actions/notes";
import { FileNotePanel } from "@/components/file-note-panel";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/notes", () => ({ getCurrentNote: vi.fn(), getNoteHistory: vi.fn(), saveNote: vi.fn() }));

const snap = (over: Partial<NoteSnapshot> = {}): NoteSnapshot => ({
  id: "n1",
  version: 2,
  body: "Hello team",
  authorId: "u1",
  authorName: "Alice",
  createdAt: new Date(Date.now() - 5 * 60_000),
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCurrentNote).mockResolvedValue(ok(snap()));
  vi.mocked(getNoteHistory).mockResolvedValue(ok([]));
});

const editor = () => screen.getByRole("textbox", { name: "File note editor" });

describe("<FileNotePanel>", () => {
  it("loads the current note with author, age and version", async () => {
    setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    expect(getCurrentNote).toHaveBeenCalledWith({ fileId: "f1" });
    expect(await screen.findByDisplayValue("Hello team")).toBeInTheDocument();
    expect(screen.getByText(/Last edited by/)).toHaveTextContent("Last edited by Alice · 5m ago · v2");
    expect(screen.getByText("Up to date")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "History" })).not.toBeInTheDocument();
  });

  it("starts empty when the file has no note", async () => {
    vi.mocked(getCurrentNote).mockResolvedValue(ok(null));
    setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    await waitFor(() => expect(editor()).toHaveValue(""));
    expect(screen.queryByText(/Last edited by/)).not.toBeInTheDocument();
    expect(screen.queryByText("Up to date")).not.toBeInTheDocument();
  });

  it("saves edits with the button and shows the new version", async () => {
    const pending = deferred<never>();
    vi.mocked(saveNote).mockReturnValue(pending.promise);
    const { user } = setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    await screen.findByDisplayValue("Hello team");
    await user.type(editor(), "!");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(saveNote).toHaveBeenCalledWith({ fileId: "f1", body: "Hello team!", baseVersion: 2 });
    expect(screen.getByRole("button", { name: "Saving…" })).toHaveAttribute("aria-busy", "true");
    expect(editor()).toBeDisabled();

    pending.resolve(ok(snap({ version: 3, body: "Hello team!", createdAt: new Date() })) as never);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Note saved (v3)"));
    expect(screen.getByText("Up to date")).toBeInTheDocument();
    expect(screen.getByText(/Last edited by/)).toHaveTextContent("just now · v3");
  });

  it("saves with Ctrl+S and Cmd+S", async () => {
    vi.mocked(saveNote).mockResolvedValue(ok(snap({ version: 3, body: "x" })));
    const { user } = setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    await screen.findByDisplayValue("Hello team");
    await user.clear(editor());
    await user.type(editor(), "x");
    fireEvent.keyDown(editor(), { key: "s", ctrlKey: true });
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(1));
    await user.type(editor(), "y");
    fireEvent.keyDown(editor(), { key: "s", metaKey: true });
    await waitFor(() => expect(saveNote).toHaveBeenCalledTimes(2));
  });

  it("does not save an unchanged note via the shortcut", async () => {
    setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    await screen.findByDisplayValue("Hello team");
    fireEvent.keyDown(editor(), { key: "s", ctrlKey: true });
    expect(saveNote).not.toHaveBeenCalled();
  });

  it("toasts a failed save and keeps the draft", async () => {
    vi.mocked(saveNote).mockResolvedValue(fail("FORBIDDEN", "Viewers cannot edit notes"));
    const { user } = setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    await screen.findByDisplayValue("Hello team");
    await user.type(editor(), "?");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Viewers cannot edit notes"));
    expect(editor()).toHaveValue("Hello team?");
    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
  });

  it("shows a newer note instead of replacing it, and saves over it only on request", async () => {
    vi.mocked(saveNote).mockResolvedValueOnce(fail("CONFLICT", "The note was changed"));
    const { user } = setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    await screen.findByDisplayValue("Hello team");
    await user.type(editor(), "!");
    vi.mocked(getCurrentNote).mockResolvedValue(ok(snap({ version: 3, body: "From Bob", authorName: "Bob" })));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("From Bob")).toBeInTheDocument();
    expect(editor()).toHaveValue("Hello team!");

    vi.mocked(saveNote).mockResolvedValueOnce(ok(snap({ version: 4, body: "Hello team!" })));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(saveNote).toHaveBeenLastCalledWith({ fileId: "f1", body: "Hello team!", baseVersion: 3 });
    await waitFor(() => expect(screen.queryByText("From Bob")).not.toBeInTheDocument());
  });

  it("is locked for read-only files", async () => {
    setup(<FileNotePanel fileId="f1" canViewHistory={false} isReadOnly />);
    await screen.findByDisplayValue("Hello team");
    expect(editor()).toBeDisabled();
    expect(editor()).toHaveAttribute("placeholder", "This file is read-only — notes cannot be edited.");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  });

  it("offers no editor when loading fails, and loads again on request", async () => {
    vi.mocked(getCurrentNote).mockResolvedValueOnce(fail("INTERNAL", "Database unavailable"));
    const { user } = setup(<FileNotePanel fileId="f1" canViewHistory={false} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("The note could not be loaded");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByDisplayValue("Hello team")).toBeInTheDocument();
  });

  it("owners/admins can browse history, newest first, refetched after a save", async () => {
    vi.mocked(getNoteHistory).mockResolvedValue(
      ok([
        snap(),
        snap({ id: "n0", version: 1, body: "", authorName: null, createdAt: new Date(Date.now() - 3 * 3600_000) }),
      ]),
    );
    vi.mocked(saveNote).mockResolvedValue(ok(snap({ version: 3, body: "Hello team 2" })));
    const { user } = setup(<FileNotePanel fileId="f1" canViewHistory />);
    await screen.findByDisplayValue("Hello team");
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(getNoteHistory).toHaveBeenCalledWith({ fileId: "f1" });
    expect(await screen.findByText("current")).toBeInTheDocument();
    expect(screen.getByText("v1")).toBeInTheDocument();
    expect(screen.getByText("— empty —")).toBeInTheDocument();
    expect(screen.getByText("Unknown")).toBeInTheDocument();
    expect(screen.getByText("3h ago")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();

    // Cached while unchanged.
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(getNoteHistory).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Edit" }));
    await user.type(editor(), " 2");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    await user.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(getNoteHistory).toHaveBeenCalledTimes(2));
  });

  it("shows an empty history and toasts a history failure", async () => {
    vi.mocked(getNoteHistory).mockResolvedValueOnce(ok([]));
    const { user, unmount } = setup(<FileNotePanel fileId="f1" canViewHistory />);
    await screen.findByDisplayValue("Hello team");
    await user.click(screen.getByRole("button", { name: "History" }));
    expect(await screen.findByText("No note history yet.")).toBeInTheDocument();
    unmount();

    vi.mocked(getNoteHistory).mockResolvedValueOnce(fail("FORBIDDEN", "History is for owners and admins"));
    const second = setup(<FileNotePanel fileId="f1" canViewHistory />);
    await screen.findByDisplayValue("Hello team");
    await second.user.click(screen.getByRole("button", { name: "History" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("History is for owners and admins"));
  });
});
