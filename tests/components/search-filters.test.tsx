import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { getUserById, searchUsers } from "@/actions/users";
import { SearchFilters } from "@/components/search-filters";
import { navigationState, routerMock } from "../helpers/next-runtime";
import { fail, ok, setup } from "../helpers/components-render";

vi.mock("@/actions/users", () => ({ getUserById: vi.fn(), searchUsers: vi.fn() }));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  navigationState.pathname = "/search";
  vi.mocked(searchUsers).mockResolvedValue(ok([]) as never);
  vi.mocked(getUserById).mockResolvedValue(ok({ id: "u-bob", name: "Bob Builder" }) as never);
  fetchMock.mockResolvedValue(Response.json({ suggestions: [] }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const lastUrl = () => new URL(routerMock.push.mock.calls.at(-1)![0], "http://x");

describe("<SearchFilters>", () => {
  it("starts clean without a Clear All button", () => {
    setup(<SearchFilters />);
    expect(screen.queryByRole("button", { name: /Clear All/ })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox")).toHaveTextContent("All File Types");
    expect(screen.getByRole("button", { name: /Select date range/ })).toBeInTheDocument();
  });

  it("adds a suggested tag filter, keeping the query", async () => {
    navigationState.searchParams = new URLSearchParams("q=report");
    fetchMock.mockResolvedValue(Response.json({ suggestions: ["finance"] }));
    const { user } = setup(<SearchFilters />);
    await user.click(screen.getByRole("button", { name: /Add tag filter/ }));
    await user.type(await screen.findByPlaceholderText("Search tag name..."), "FIN");
    await user.click(await screen.findByRole("option", { name: "#finance" }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/tags/autocomplete?q=fin");
    expect(lastUrl().pathname).toBe("/search");
    expect(lastUrl().searchParams.get("tags")).toBe("finance");
    expect(lastUrl().searchParams.get("q")).toBe("report");
    expect(screen.getByText("#finance")).toBeInTheDocument();
  });

  it("adds a typed tag and removes tags from the URL", async () => {
    navigationState.searchParams = new URLSearchParams("tags=a,b");
    const { user } = setup(<SearchFilters />);
    await user.click(screen.getByRole("button", { name: /Add tag filter/ }));
    await user.type(await screen.findByPlaceholderText("Search tag name..."), " New ");
    await user.click(await screen.findByRole("option", { name: 'Filter by "#new"' }));
    expect(lastUrl().searchParams.get("tags")).toBe("a,b,new");

    const chip = screen.getByText("#a");
    await user.click(chip.querySelector("button")!);
    expect(lastUrl().searchParams.get("tags")).toBe("b,new");
  });

  it("ignores a tag that is already filtered", async () => {
    navigationState.searchParams = new URLSearchParams("tags=a");
    const { user } = setup(<SearchFilters />);
    await user.click(screen.getByRole("button", { name: /Add tag filter/ }));
    await user.type(await screen.findByPlaceholderText("Search tag name..."), "a");
    await user.click(await screen.findByRole("option", { name: 'Filter by "#a"' }));
    expect(routerMock.push).not.toHaveBeenCalled();
  });

  it("filters by file type and back to all", async () => {
    const { user } = setup(<SearchFilters />);
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "PDF Document (.pdf)" }));
    expect(lastUrl().searchParams.get("mimeType")).toBe("application/pdf");
    await user.click(screen.getByRole("combobox"));
    await user.click(await screen.findByRole("option", { name: "All File Types" }));
    expect(lastUrl().searchParams.has("mimeType")).toBe(false);
  });

  it("filters by uploader picked from a people search, and removes it", async () => {
    vi.mocked(searchUsers).mockResolvedValue(
      ok([{ id: "u-bob", name: "Bob Builder", email: "b@x.io", image: null, username: "bob" }]) as never,
    );
    const { user } = setup(<SearchFilters />);
    await user.click(screen.getByRole("button", { name: /Search uploader/ }));
    await user.type(await screen.findByPlaceholderText("Search user name/email..."), "bo");
    await user.click(await screen.findByRole("option", { name: /Bob Builder/ }));
    expect(searchUsers).toHaveBeenCalledWith("bo");
    expect(lastUrl().searchParams.get("uploaderId")).toBe("u-bob");
    expect(screen.getByText("Bob Builder")).toBeInTheDocument();
    await user.click(screen.getByText("Bob Builder").parentElement!.nextElementSibling as HTMLElement);
    expect(lastUrl().searchParams.has("uploaderId")).toBe(false);
  });

  it("resolves the uploader name from the URL, falling back to a generic label", async () => {
    navigationState.searchParams = new URLSearchParams("uploaderId=u-bob");
    const { unmount } = setup(<SearchFilters />);
    expect(await screen.findByText("Bob Builder")).toBeInTheDocument();
    expect(getUserById).toHaveBeenCalledWith("u-bob");
    unmount();
    vi.mocked(getUserById).mockResolvedValueOnce(fail("UNAUTHORIZED", "no"));
    setup(<SearchFilters />);
    expect(await screen.findByText("Selected User")).toBeInTheDocument();
  });

  it("shows a date range from the URL and Clear All keeps only q", async () => {
    navigationState.searchParams = new URLSearchParams(
      "q=x&start=2026-01-05&end=2026-01-20&tags=a&mimeType=text%2Fplain&page=3",
    );
    const { user } = setup(<SearchFilters />);
    expect(screen.getByRole("button", { name: /Jan 0[45] - Jan (19|20)/ })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Clear All/ }));
    expect(routerMock.push).toHaveBeenLastCalledWith("/search?q=x");
    await waitFor(() => expect(screen.queryByText("#a")).not.toBeInTheDocument());
  });

  it("applies a date range only once both ends are picked", async () => {
    navigationState.searchParams = new URLSearchParams("start=2026-03-01&end=2026-03-02");
    const { user } = setup(<SearchFilters />);
    await user.click(screen.getByRole("button", { name: /Mar 0/ }));
    const days = await screen.findAllByRole("button", { name: /March 10th|March 10,/ });
    // Clicking a day inside an existing range restarts or adjusts it; either way the URL updates only for full ranges.
    await user.click(days[0]);
    const calls = routerMock.push.mock.calls.map((c) => new URL(c[0], "http://x").searchParams);
    for (const p of calls) {
      expect(p.has("start")).toBe(p.has("end"));
    }
  });
});
