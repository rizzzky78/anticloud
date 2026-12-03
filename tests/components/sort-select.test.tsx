import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SortSelect } from "@/components/sort-select";
import { navigationState, routerMock } from "../helpers/next-runtime";

describe("<SortSelect>", () => {
  it("shows the current sort as the selected label", () => {
    render(<SortSelect sort="name" dir="asc" />);
    expect(screen.getByRole("combobox", { name: "Sort files" })).toHaveTextContent("Name (A–Z)");
  });

  it("pushes the new sort into the URL, keeping other params and dropping page", async () => {
    navigationState.pathname = "/files";
    navigationState.searchParams = new URLSearchParams("folder=%2Fdocs&page=3");
    const user = userEvent.setup();
    render(<SortSelect sort="date" dir="desc" />);

    await user.click(screen.getByRole("combobox", { name: "Sort files" }));
    await user.click(await screen.findByRole("option", { name: "Largest first" }));

    expect(routerMock.push).toHaveBeenCalledTimes(1);
    const url = new URL(routerMock.push.mock.calls[0][0], "http://x");
    expect(url.pathname).toBe("/files");
    expect(url.searchParams.get("sort")).toBe("size");
    expect(url.searchParams.get("dir")).toBe("desc");
    expect(url.searchParams.get("folder")).toBe("/docs");
    expect(url.searchParams.has("page")).toBe(false);
  });
});
