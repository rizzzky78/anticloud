import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { SearchInput } from "@/components/search-input";
import { navigationState, routerMock } from "../helpers/next-runtime";
import { setup } from "../helpers/components-render";

describe("<SearchInput>", () => {
  it("prefills from ?q and keeps other params on submit", async () => {
    navigationState.searchParams = new URLSearchParams("q=old&type=pdf");
    const { user } = setup(<SearchInput />);
    const box = screen.getByRole("textbox", { name: "Search files" });
    expect(box).toHaveValue("old");
    await user.clear(box);
    await user.type(box, "  new term {Enter}");
    expect(routerMock.push).toHaveBeenCalledWith("/search?q=new+term&type=pdf");
  });

  it("drops q when submitted empty", async () => {
    navigationState.searchParams = new URLSearchParams("type=pdf");
    const { user } = setup(<SearchInput placeholder="Find" />);
    expect(screen.getByPlaceholderText("Find")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear search" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Search" }));
    expect(routerMock.push).toHaveBeenCalledWith("/search?type=pdf");
  });

  it("clears the query", async () => {
    navigationState.searchParams = new URLSearchParams("q=abc&page=2");
    const { user } = setup(<SearchInput />);
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByRole("textbox", { name: "Search files" })).toHaveValue("");
    expect(routerMock.push).toHaveBeenCalledWith("/search?page=2");
  });
});
