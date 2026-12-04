import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { AudioPlayer, ImageViewer, VideoPlayer } from "@/components/file-media-viewer";
import { setup } from "../helpers/components-render";

// media-chrome subscribes to events on media.textTracks / audioTracks /
// videoTracks; jsdom exposes them as plain arrays. Give each media element
// empty, listenable lists.
for (const prop of ["textTracks", "audioTracks", "videoTracks"] as const) {
  const lists = new WeakMap<HTMLMediaElement, unknown>();
  Object.defineProperty(HTMLMediaElement.prototype, prop, {
    configurable: true,
    get(this: HTMLMediaElement) {
      if (!lists.has(this)) {
        const target = new EventTarget();
        lists.set(
          this,
          Object.assign([], {
            addEventListener: target.addEventListener.bind(target),
            removeEventListener: target.removeEventListener.bind(target),
            dispatchEvent: target.dispatchEvent.bind(target),
            getTrackById: () => null,
          }),
        );
      }
      return lists.get(this);
    },
  });
}

describe("<ImageViewer>", () => {
  it("renders the image with zoom, rotate and reset controls", () => {
    render(<ImageViewer src="/api/files/f1" alt="photo.jpg" />);
    expect(screen.getByRole("img", { name: "photo.jpg" })).toHaveAttribute("src", "/api/files/f1");
    for (const name of ["Zoom in", "Zoom out", "Rotate", "Reset view"]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("rotates in 90° steps, wraps at 360 and resets", async () => {
    const { user } = setup(<ImageViewer src="/api/files/f1" alt="photo.jpg" />);
    const img = screen.getByRole("img", { name: "photo.jpg" });
    expect(img.style.transform).toBe("rotate(0deg)");
    await user.click(screen.getByRole("button", { name: "Rotate" }));
    expect(img.style.transform).toBe("rotate(90deg)");
    await user.click(screen.getByRole("button", { name: "Rotate" }));
    await user.click(screen.getByRole("button", { name: "Rotate" }));
    await user.click(screen.getByRole("button", { name: "Rotate" }));
    expect(img.style.transform).toBe("rotate(0deg)");
    await user.click(screen.getByRole("button", { name: "Rotate" }));
    await user.click(screen.getByRole("button", { name: "Reset view" }));
    expect(img.style.transform).toBe("rotate(0deg)");
  });

  it("zoom buttons are clickable without errors", async () => {
    const { user } = setup(<ImageViewer src="/api/files/f1" alt="photo.jpg" />);
    await user.click(screen.getByRole("button", { name: "Zoom in" }));
    await user.click(screen.getByRole("button", { name: "Zoom out" }));
    expect(screen.getByRole("img", { name: "photo.jpg" })).toBeInTheDocument();
  });

  it("shows a fallback when the image cannot load", () => {
    render(<ImageViewer src="/api/files/f1" alt="photo.jpg" />);
    fireEvent.error(screen.getByRole("img", { name: "photo.jpg" }));
    expect(screen.getByText("Could not load image")).toBeInTheDocument();
    expect(screen.getByText("The file may be unavailable or corrupted.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Zoom in" })).not.toBeInTheDocument();
  });
});

describe("<VideoPlayer>", () => {
  it("renders a labelled, metadata-preloaded inline video", () => {
    const { container } = render(<VideoPlayer src="/api/files/v1" alt="clip.mp4" />);
    const video = container.querySelector("video")!;
    expect(video).toHaveAttribute("src", "/api/files/v1");
    expect(video).toHaveAttribute("aria-label", "clip.mp4");
    expect(video).toHaveAttribute("preload", "metadata");
    expect(video).toHaveAttribute("slot", "media");
  });
});

describe("<AudioPlayer>", () => {
  it("renders the title and a labelled audio element", () => {
    const { container } = render(<AudioPlayer src="/api/files/a1" alt="song.mp3" />);
    expect(screen.getByTitle("song.mp3")).toHaveTextContent("song.mp3");
    expect(screen.getByText("Audio file")).toBeInTheDocument();
    const audio = container.querySelector("audio")!;
    expect(audio).toHaveAttribute("src", "/api/files/a1");
    expect(audio).toHaveAttribute("aria-label", "song.mp3");
  });
});
