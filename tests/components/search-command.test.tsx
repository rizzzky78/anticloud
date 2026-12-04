import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { search } from "@/actions/search";
import { SearchCommand } from "@/components/search-command";
import { routerMock } from "../helpers/next-runtime";
import { fail, ok, setup } from "../helpers/components-render";
import { fileMeta } from "../helpers/components-fixtures";

vi.mock("@/actions/search", () => ({ search: vi.fn() }));

const result = (id: string, name: string) => {
  const { objectKey: _o, permanentUrlToken: _p, ...rest } = fileMeta({ id, displayName: name, folderPath: "/docs", size: "1024" });
  return { ...rest, owner: null, tags: [] };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(search).mockResolvedValue(ok({ results: [] }) as never);
});

function renderCmd(open = true) {
  const onOpenChange = vi.fn();
  return { onOpenChange, ...setup(<SearchCommand open={open} onOpenChange={onOpenChange} />) };
}
const input = () => screen.getByPlaceholderText("Type to search files, tags, or mentions...");

describe("<SearchCommand>", () => {
  it("toggles with Ctrl+K / Cmd+K", () => {
    const { onOpenChange, rerender } = renderCmd(false);
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    rerender(<SearchCommand open onOpenChange={onOpenChange} />);
    fireEvent.keyDown(document, { key: "k", metaKey: true });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    fireEvent.keyDown(document, { key: "k" });
    expect(onOpenChange).toHaveBeenCalledTimes(2);
  });

  it("shows a hint before typing", () => {
    renderCmd();
    expect(screen.getByText("Type a name, #tag, or @mention to start searching")).toBeInTheDocument();
  });

  it("searches the trimmed query and shows at most five results", async () => {
    vi.mocked(search).mockResolvedValue(
      ok({ results: Array.from({ length: 7 }, (_, i) => result(`f${i}`, `file-${i}.pdf`)) }) as never,
    );
    const { user } = renderCmd();
    await user.type(input(), "  file ");
    expect(await screen.findByText("file-0.pdf")).toBeInTheDocument();
    expect(search).toHaveBeenLastCalledWith({ query: "file" });
    expect(screen.queryByText("file-5.pdf")).not.toBeInTheDocument();
    expect(screen.getAllByText("/docs • 1 KB")).toHaveLength(5);
  });

  it("opens a selected file", async () => {
    vi.mocked(search).mockResolvedValue(ok({ results: [result("abc", "budget.xlsx")] }) as never);
    const { user, onOpenChange } = renderCmd();
    await user.type(input(), "budget");
    await user.click(await screen.findByRole("option", { name: /budget.xlsx/ }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(routerMock.push).toHaveBeenCalledWith("/files/abc");
  });

  it("links to the full search page", async () => {
    const { user } = renderCmd();
    await user.type(input(), "q3 & co");
    await user.click(await screen.findByRole("option", { name: /See all results for/ }));
    expect(routerMock.push).toHaveBeenCalledWith("/search?q=q3%20%26%20co");
  });

  it("offers only the see-all action when nothing matched", async () => {
    const { user } = renderCmd();
    await user.type(input(), "zzz");
    await waitFor(() => expect(search).toHaveBeenCalledWith({ query: "zzz" }));
    expect(await screen.findByRole("option", { name: /See all results for/ })).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(1);
    // Actual behaviour: cmdk only renders <CommandEmpty> when no item is mounted,
    // and the "See all results" item always is, so "No files found" never shows.
    expect(screen.queryByText(/No files found matching/)).not.toBeInTheDocument();
  });

  it("logs and survives a failed search", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(search).mockResolvedValue(fail("UNAUTHORIZED", "Authentication required"));
    const { user } = renderCmd();
    await user.type(input(), "x");
    await waitFor(() => expect(err).toHaveBeenCalled());
    expect(await screen.findByRole("option", { name: /See all results for/ })).toBeInTheDocument();
  });
});
