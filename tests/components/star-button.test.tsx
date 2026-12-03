import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { setStarred } from "@/actions/stars";
import { StarButton } from "@/components/star-button";
import { deferred, fail, ok, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/actions/stars", () => ({ setStarred: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

describe("<StarButton>", () => {
  it("renders the unstarred state with accessible name and aria-pressed=false", () => {
    setup(<StarButton fileId="f1" initialStarred={false} />);
    const btn = screen.getByRole("button", { name: "Star" });
    expect(btn).toHaveAttribute("aria-pressed", "false");
    expect(btn).toHaveAttribute("title", "Add to Starred");
  });

  it("renders the starred state", () => {
    setup(<StarButton fileId="f1" initialStarred />);
    const btn = screen.getByRole("button", { name: "Unstar" });
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(btn).toHaveAttribute("title", "Remove from Starred");
  });

  it("optimistically stars, disables while pending, then calls onChange", async () => {
    const pending = deferred<Awaited<ReturnType<typeof setStarred>>>();
    vi.mocked(setStarred).mockReturnValue(pending.promise);
    const onChange = vi.fn();
    const { user } = setup(<StarButton fileId="f1" initialStarred={false} onChange={onChange} />);

    await user.click(screen.getByRole("button", { name: "Star" }));
    expect(setStarred).toHaveBeenCalledWith({ fileId: "f1", starred: true });
    const btn = screen.getByRole("button", { name: "Unstar" });
    expect(btn).toHaveAttribute("aria-pressed", "true");
    expect(btn).toBeDisabled();
    expect(onChange).not.toHaveBeenCalled();

    pending.resolve(ok({ starred: true }) as never);
    await waitFor(() => expect(btn).toBeEnabled());
    expect(onChange).toHaveBeenCalledWith(true);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("unstars a starred file", async () => {
    vi.mocked(setStarred).mockResolvedValue(ok({ starred: false }) as never);
    const onChange = vi.fn();
    const { user } = setup(<StarButton fileId="f9" initialStarred onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Unstar" }));
    expect(setStarred).toHaveBeenCalledWith({ fileId: "f9", starred: false });
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(false));
    expect(screen.getByRole("button", { name: "Star" })).toHaveAttribute("aria-pressed", "false");
  });

  it("rolls back and shows the server message when the action fails", async () => {
    vi.mocked(setStarred).mockResolvedValue(fail("FORBIDDEN", "You cannot star this file"));
    const onChange = vi.fn();
    const { user } = setup(<StarButton fileId="f1" initialStarred={false} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Star" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("You cannot star this file"));
    expect(screen.getByRole("button", { name: "Star" })).toHaveAttribute("aria-pressed", "false");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("falls back to a generic message when the action rejects with a non-Error", async () => {
    vi.mocked(setStarred).mockRejectedValue("boom");
    const { user } = setup(<StarButton fileId="f1" initialStarred />);
    await user.click(screen.getByRole("button", { name: "Unstar" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to update star"));
    expect(screen.getByRole("button", { name: "Unstar" })).toHaveAttribute("aria-pressed", "true");
  });

  it("does not propagate the click to a parent link/row", async () => {
    vi.mocked(setStarred).mockResolvedValue(ok({ starred: true }) as never);
    const parentClick = vi.fn();
    const { user } = setup(
      <div onClick={parentClick}>
        <StarButton fileId="f1" initialStarred={false} />
      </div>,
    );
    await user.click(screen.getByRole("button", { name: "Star" }));
    expect(parentClick).not.toHaveBeenCalled();
  });
});
