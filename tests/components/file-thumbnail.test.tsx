import { describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { FileThumbnail } from "@/components/file-thumbnail";

const svgCount = (el: Element) => el.querySelectorAll("svg").length;

describe("<FileThumbnail>", () => {
  it("lazy-loads an image preview without audit logging (preview=1)", () => {
    render(<FileThumbnail fileId="f1" mimeType="image/png" displayName="cat.png" variant="grid" />);
    const img = screen.getByRole("img", { name: "cat.png" });
    expect(img).toHaveAttribute("src", "/api/files/f1?preview=1");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("decoding", "async");
    expect(img).toHaveClass("opacity-0");
  });

  it("shows the mime icon until the image paints, then hides it", () => {
    const { container } = render(<FileThumbnail fileId="f1" mimeType="image/png" displayName="cat.png" variant="grid" />);
    expect(svgCount(container)).toBe(1);
    fireEvent.load(screen.getByRole("img", { name: "cat.png" }));
    expect(screen.getByRole("img", { name: "cat.png" })).toHaveClass("opacity-100");
    expect(svgCount(container)).toBe(0);
  });

  it("falls back to the icon when the image fails", () => {
    const { container } = render(<FileThumbnail fileId="f1" mimeType="image/png" displayName="cat.png" variant="grid" />);
    fireEvent.error(screen.getByRole("img", { name: "cat.png" }));
    expect(screen.queryByRole("img", { name: "cat.png" })).not.toBeInTheDocument();
    expect(svgCount(container)).toBe(1);
  });

  it("uses a metadata-only muted video for the first frame and adds a play badge once loaded", () => {
    const { container } = render(<FileThumbnail fileId="v1" mimeType="video/mp4" displayName="clip.mp4" variant="grid" />);
    const video = container.querySelector("video")!;
    expect(video).toHaveAttribute("src", "/api/files/v1?preview=1#t=0.1");
    expect(video).toHaveAttribute("preload", "metadata");
    expect(video.muted).toBe(true);
    expect(container.querySelector("[class*='bg-black/10']")).toBeNull();
    fireEvent.loadedData(video);
    expect(container.querySelector("[class*='bg-black/10']")).not.toBeNull();
  });

  it("falls back to the icon when the video fails", () => {
    const { container } = render(<FileThumbnail fileId="v1" mimeType="video/mp4" displayName="clip.mp4" variant="list" />);
    fireEvent.error(container.querySelector("video")!);
    expect(container.querySelector("video")).toBeNull();
    expect(svgCount(container)).toBe(1);
  });

  it("renders only the icon for non-media files", () => {
    const { container } = render(<FileThumbnail fileId="d1" mimeType="application/pdf" displayName="a.pdf" variant="list" />);
    expect(container.querySelector("img, video")).toBeNull();
    expect(svgCount(container)).toBe(1);
  });

  it("list variant: small chip with media and a play overlay for loaded videos", () => {
    const { container } = render(<FileThumbnail fileId="v1" mimeType="video/webm" displayName="clip.webm" variant="list" />);
    expect(container.firstElementChild).toHaveClass("size-9");
    fireEvent.loadedData(container.querySelector("video")!);
    expect(container.querySelector("[class*='bg-black/15']")).not.toBeNull();
  });
});
