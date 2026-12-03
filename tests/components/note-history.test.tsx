import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { getNoteHistory, type NoteSnapshot } from "@/actions/notes";
import { NoteHistoryDialog } from "@/components/note-history";
import { fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/notes", () => ({ getNoteHistory: vi.fn() }));

const snap = (over: Partial<NoteSnapshot> = {}): NoteSnapshot => ({
  id: "n2",
  version: 2,
  body: "Second draft",
  authorId: "u1",
  authorName: "Alice",
  createdAt: new Date(),
  ...over,
});

beforeEach(() => vi.clearAllMocks());

describe("<NoteHistoryDialog>", () => {
  it("renders nothing and loads nothing without permission", () => {
    const { container } = setup(<NoteHistoryDialog fileId="f1" isOpen onOpenChange={vi.fn()} canView={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(getNoteHistory).not.toHaveBeenCalled();
  });

  it("does not load while closed", () => {
    setup(<NoteHistoryDialog fileId="f1" isOpen={false} onOpenChange={vi.fn()} canView />);
    expect(getNoteHistory).not.toHaveBeenCalled();
  });

  it("loads up to 50 versions and shows them newest first", async () => {
    vi.mocked(getNoteHistory).mockResolvedValue(
      ok([snap(), snap({ id: "n1", version: 1, body: "", authorName: null })]),
    );
    setup(<NoteHistoryDialog fileId="f1" isOpen onOpenChange={vi.fn()} canView />);
    expect(screen.getByRole("dialog", { name: "Note Version History" })).toBeInTheDocument();
    expect(getNoteHistory).toHaveBeenCalledWith({ fileId: "f1", limit: 50 });
    expect(await screen.findByText("Second draft")).toBeInTheDocument();
    expect(screen.getByText("Current Version")).toBeInTheDocument();
    expect(screen.getAllByText("Current Version")).toHaveLength(1);
    expect(screen.getByText("v1")).toBeInTheDocument();
    expect(screen.getByText("Empty note body")).toBeInTheDocument();
    expect(screen.getByText("System / Unknown")).toBeInTheDocument();
  });

  it("shows an empty state", async () => {
    vi.mocked(getNoteHistory).mockResolvedValue(ok([]));
    setup(<NoteHistoryDialog fileId="f1" isOpen onOpenChange={vi.fn()} canView />);
    expect(await screen.findByText("No version history recorded yet")).toBeInTheDocument();
  });

  it("shows an error state and toasts on failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getNoteHistory).mockResolvedValue(fail("FORBIDDEN", "History is for owners and admins"));
    setup(<NoteHistoryDialog fileId="f1" isOpen onOpenChange={vi.fn()} canView />);
    expect(await screen.findByText("Failed to load note history")).toBeInTheDocument();
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("History is for owners and admins"));
  });
});
