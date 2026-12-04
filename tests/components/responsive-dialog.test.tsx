import { afterEach, describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/responsive-dialog";
import { setup } from "../helpers/components-render";

// vaul (Drawer) captures the pointer on press; jsdom lacks the API.
Element.prototype.setPointerCapture ??= () => {};

const DESKTOP_WIDTH = window.innerWidth;
function setWidth(px: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: px });
}
afterEach(() => setWidth(DESKTOP_WIDTH));

function Example({ contentClass = "sm:max-w-md p-6" }: { contentClass?: string }) {
  return (
    <Dialog>
      <DialogTrigger>Open settings</DialogTrigger>
      <DialogContent className={contentClass}>
        <DialogHeader>
          <DialogTitle>Folder settings</DialogTitle>
          <DialogDescription>Change who can see this folder.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

describe("responsive dialog", () => {
  it("is a centered dialog from md up, keeping its sizing classes", async () => {
    setWidth(1024);
    const { user } = setup(<Example />);
    await user.click(screen.getByRole("button", { name: "Open settings" }));
    const dialog = await screen.findByRole("dialog", { name: "Folder settings" });
    expect(dialog).toHaveAttribute("data-slot", "dialog-content");
    expect(dialog).toHaveClass("sm:max-w-md", "p-6", "overflow-y-auto");
    expect(dialog).toHaveAccessibleDescription("Change who can see this folder.");
    expect(screen.getByRole("button", { name: "Done" }).parentElement).not.toHaveClass("[&_button]:w-full");

    await user.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("is a bottom sheet on phones, dropping desktop sizing and padding", async () => {
    setWidth(375);
    const { user } = setup(<Example />);
    await user.click(screen.getByRole("button", { name: "Open settings" }));
    const sheet = await screen.findByRole("dialog", { name: "Folder settings" });
    expect(sheet).toHaveAttribute("data-slot", "drawer-content");
    expect(sheet).toHaveAccessibleDescription("Change who can see this folder.");
    const inner = sheet.querySelector(":scope > div.grid")!;
    expect(inner).toHaveClass("px-4", "pt-4");
    expect(inner).not.toHaveClass("sm:max-w-md");
    expect(inner).not.toHaveClass("p-6");
    // Footer buttons become full-width touch targets.
    expect(screen.getByRole("button", { name: "Done" }).parentElement).toHaveClass("[&_button]:w-full");
  });

  it("does not add padding on phones when the content pads itself (p-0)", async () => {
    setWidth(375);
    const { user } = setup(<Example contentClass="p-0 gap-0" />);
    await user.click(screen.getByRole("button", { name: "Open settings" }));
    const sheet = await screen.findByRole("dialog", { name: "Folder settings" });
    const inner = sheet.querySelector(":scope > div.grid")!;
    expect(inner).not.toHaveClass("px-4");
    expect(inner).toHaveClass("gap-0");
    expect(inner).not.toHaveClass("p-0");
  });
});
