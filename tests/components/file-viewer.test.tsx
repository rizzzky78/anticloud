import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { act, fireEvent, renderHook, screen, within } from "@testing-library/react";
import {
  AppFileViewer,
  FileViewer,
  usePreviewParam,
  viewerLinkClick,
  type ViewerFile,
} from "@/components/file-viewer";
import { navigationState } from "../helpers/next-runtime";
import { setup } from "../helpers/components-render";

const FILES: ViewerFile[] = [
  { id: "f1", displayName: "photo.png", mimeType: "image/png", size: "2048" },
  { id: "f2", displayName: "notes.txt", mimeType: "text/plain", size: 10 },
  { id: "f3", displayName: "setup.exe", mimeType: "application/x-msdownload", size: "1048576" },
];

/** FileViewer with its open id held in state, like a listing. */
function renderViewer(openId: string | null = "f1", extra: Partial<React.ComponentProps<typeof FileViewer>> = {}) {
  const onClose = vi.fn();
  const onReachEnd = vi.fn();
  const navigations: string[] = [];
  function Host() {
    const [id, setId] = useState<string | null>(openId);
    return (
      <>
        <input aria-label="outside" />
        <FileViewer
          files={FILES}
          openId={id}
          onNavigate={(next) => {
            navigations.push(next);
            setId(next);
          }}
          onClose={() => {
            onClose();
            setId(null);
          }}
          onReachEnd={onReachEnd}
          renderContent={(f) => <div data-testid="content">{f.displayName} body</div>}
          renderActions={(f) => <button type="button">Act on {f.displayName}</button>}
          {...extra}
        />
      </>
    );
  }
  return { ...setup(<Host />), onClose, onReachEnd, navigations };
}
const dialog = () => screen.getByRole("dialog");

describe("<FileViewer>", () => {
  it("renders nothing while no file is open", () => {
    renderViewer(null);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("stays closed for an id that is not in the list", () => {
    renderViewer("missing");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("titles the slide with name, position, size and type", () => {
    renderViewer("f1");
    expect(dialog()).toHaveAccessibleName("photo.png");
    expect(dialog()).toHaveAccessibleDescription("1 of 3 · 2 KB · image/png");
    expect(screen.getByTestId("content")).toHaveTextContent("photo.png body");
    expect(screen.getByRole("button", { name: "Act on photo.png" })).toBeInTheDocument();
  });

  it("offers only Next on the first file and only Previous on the last", async () => {
    const { user } = renderViewer("f1");
    expect(screen.queryByRole("button", { name: /^Previous:/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next: notes.txt" }));
    expect(dialog()).toHaveAccessibleDescription(/^2 of 3/);
    expect(screen.getByRole("button", { name: "Previous: photo.png" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Next: setup.exe" }));
    expect(screen.queryByRole("button", { name: /^Next:/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Previous: notes.txt" }));
    expect(screen.getByTestId("content")).toHaveTextContent("notes.txt body");
  });

  it("moves with the arrow keys and stops at either end", () => {
    const { navigations } = renderViewer("f1");
    fireEvent.keyDown(dialog(), { key: "ArrowLeft" });
    expect(navigations).toEqual([]);
    fireEvent.keyDown(dialog(), { key: "ArrowRight" });
    fireEvent.keyDown(dialog(), { key: "ArrowRight" });
    fireEvent.keyDown(dialog(), { key: "ArrowRight" });
    expect(navigations).toEqual(["f2", "f3"]);
    fireEvent.keyDown(dialog(), { key: "ArrowLeft" });
    expect(navigations).toEqual(["f2", "f3", "f2"]);
  });

  it.each([
    ["Ctrl", { ctrlKey: true }],
    ["Alt", { altKey: true }],
    ["Meta", { metaKey: true }],
  ])("leaves %s+arrow to the browser", (_label, mods) => {
    const { navigations } = renderViewer("f1");
    fireEvent.keyDown(dialog(), { key: "ArrowRight", ...mods });
    expect(navigations).toEqual([]);
  });

  it("leaves arrows inside text fields and media controls to them", () => {
    const { navigations } = renderViewer("f1", {
      renderContent: () => (
        <div>
          <input aria-label="search in file" />
          <textarea aria-label="comment" />
          <div contentEditable="true" suppressContentEditableWarning aria-label="editor">
            x
          </div>
          <button type="button">plain</button>
        </div>
      ),
    });
    for (const name of ["search in file", "comment"]) {
      fireEvent.keyDown(screen.getByRole("textbox", { name }), { key: "ArrowRight" });
    }
    fireEvent.keyDown(screen.getByLabelText("editor"), { key: "ArrowRight" });
    expect(navigations).toEqual([]);
    fireEvent.keyDown(screen.getByRole("button", { name: "plain" }), { key: "ArrowRight" });
    expect(navigations).toEqual(["f2"]);
  });

  it("closes with the close button", async () => {
    const { user, onClose } = renderViewer("f1");
    await user.click(screen.getByRole("button", { name: "Close viewer" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes with Escape", async () => {
    const { user, onClose } = renderViewer("f2");
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks for more files when the last loaded file is shown", async () => {
    const { user, onReachEnd } = renderViewer("f2");
    expect(onReachEnd).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Next: setup.exe" }));
    expect(onReachEnd).toHaveBeenCalledTimes(1);
  });
});

describe("viewerLinkClick", () => {
  const click = (init: Partial<MouseEvent> = {}) => {
    const preventDefault = vi.fn();
    return { event: { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, preventDefault, ...init } as unknown as React.MouseEvent, preventDefault };
  };

  it("opens the viewer on a plain left click instead of following the link", () => {
    const onOpen = vi.fn();
    const { event, preventDefault } = click();
    viewerLinkClick(onOpen)(event);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalled();
  });

  it.each([
    ["middle click", { button: 1 }],
    ["Ctrl+click", { ctrlKey: true }],
    ["Cmd+click", { metaKey: true }],
    ["Shift+click", { shiftKey: true }],
    ["Alt+click", { altKey: true }],
  ])("keeps the native link behaviour for a %s", (_label, init) => {
    const onOpen = vi.fn();
    const { event, preventDefault } = click(init);
    viewerLinkClick(onOpen)(event);
    expect(onOpen).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it("does nothing without a viewer", () => {
    const { event, preventDefault } = click();
    viewerLinkClick(undefined)(event);
    expect(preventDefault).not.toHaveBeenCalled();
  });
});

describe("usePreviewParam", () => {
  let push: ReturnType<typeof vi.spyOn>;
  let replace: ReturnType<typeof vi.spyOn>;
  let back: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    window.history.replaceState(null, "", "/files?folderPath=%2Fdocs#top");
    push = vi.spyOn(window.history, "pushState");
    replace = vi.spyOn(window.history, "replaceState");
    back = vi.spyOn(window.history, "back").mockImplementation(() => {});
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("reads the open file from ?preview", () => {
    navigationState.searchParams = new URLSearchParams("preview=f2");
    const { result } = renderHook(() => usePreviewParam());
    expect(result.current.openId).toBe("f2");
  });

  it("pushes a history entry when opening, keeping other params and the hash", () => {
    const { result } = renderHook(() => usePreviewParam());
    expect(result.current.openId).toBeNull();
    act(() => result.current.open("f1"));
    expect(push).toHaveBeenCalledWith(null, "", "/files?folderPath=%2Fdocs&preview=f1#top");
    expect(replace).not.toHaveBeenCalled();
  });

  it("replaces the entry while moving between files", () => {
    const { result } = renderHook(() => usePreviewParam());
    act(() => result.current.open("f1"));
    act(() => result.current.navigate("f2"));
    expect(replace).toHaveBeenLastCalledWith(null, "", "/files?folderPath=%2Fdocs&preview=f2#top");
    // Opening again from inside the viewer does not stack entries.
    act(() => result.current.open("f3"));
    expect(push).toHaveBeenCalledTimes(1);
  });

  it("closes with history.back() after opening, so Back and Close agree", () => {
    const { result } = renderHook(() => usePreviewParam());
    act(() => result.current.open("f1"));
    act(() => result.current.close());
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("strips ?preview in place when the viewer was opened from a shared URL", () => {
    window.history.replaceState(null, "", "/files?preview=f1");
    replace.mockClear();
    const { result } = renderHook(() => usePreviewParam());
    act(() => result.current.close());
    expect(back).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledWith(null, "", "/files");
  });
});

describe("<AppFileViewer>", () => {
  function renderApp(openId: string, files: ViewerFile[] = FILES) {
    const viewer = { openId, open: vi.fn(), navigate: vi.fn(), close: vi.fn() };
    return { ...setup(<AppFileViewer files={files} viewer={viewer} />), viewer };
  }

  it("previews a supported file with download, new-tab and details actions", () => {
    renderApp("f1");
    const d = dialog();
    expect(within(d).getByRole("img", { name: "photo.png" })).toBeInTheDocument();
    expect(within(d).getByRole("link", { name: "Download" })).toHaveAttribute("href", "/api/files/f1?download=1");
    expect(within(d).getByRole("link", { name: "Download" })).toHaveAttribute("download", "photo.png");
    const newTab = within(d).getByRole("link", { name: "Open in new tab" });
    expect(newTab).toHaveAttribute("href", "/view/f1");
    expect(newTab).toHaveAttribute("target", "_blank");
    expect(within(d).getByRole("link", { name: "Details" })).toHaveAttribute("href", "/files/f1");
  });

  it("explains an unpreviewable file and still offers download and details", () => {
    renderApp("f3");
    const d = dialog();
    expect(within(d).getByText("No preview available")).toBeInTheDocument();
    expect(within(d).queryByRole("link", { name: "Open in new tab" })).not.toBeInTheDocument();
    const downloads = within(d).getAllByRole("link", { name: "Download" });
    expect(downloads.map((a) => a.getAttribute("href"))).toEqual(["/api/files/f3?download=1", "/api/files/f3?download=1"]);
    expect(within(d).getByRole("link", { name: "Open details" })).toHaveAttribute("href", "/files/f3");
  });

  it("keeps a password-protected file locked: no bytes, no download, unlock via details", () => {
    renderApp("p1", [{ id: "p1", displayName: "secret.png", mimeType: "image/png", size: 5, hasPassword: true }]);
    const d = dialog();
    expect(within(d).getByText("This file is password-protected")).toBeInTheDocument();
    expect(within(d).getByText("Unlock it on its details page to preview or download it.")).toBeInTheDocument();
    expect(within(d).queryByRole("img")).not.toBeInTheDocument();
    expect(within(d).queryByRole("link", { name: "Download" })).not.toBeInTheDocument();
    expect(within(d).queryByRole("link", { name: "Open in new tab" })).not.toBeInTheDocument();
    expect(within(d).getByRole("link", { name: "Open details" })).toHaveAttribute("href", "/files/p1");
    expect(d.querySelector('[src*="/api/files/p1"]')).toBeNull();
  });

  it("routes navigation and closing through the shared preview param", async () => {
    const { user, viewer } = renderApp("f1");
    await user.click(screen.getByRole("button", { name: "Next: notes.txt" }));
    expect(viewer.navigate).toHaveBeenCalledWith("f2");
    await user.click(screen.getByRole("button", { name: "Close viewer" }));
    expect(viewer.close).toHaveBeenCalledTimes(1);
  });
});
