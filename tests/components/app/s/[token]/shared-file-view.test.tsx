import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { SharedFileView } from "@/app/s/[token]/shared-file-view";
import { formatDate } from "@/lib/format";

// media-chrome subscribes to events on media track lists; jsdom exposes plain arrays.
for (const prop of ["textTracks", "audioTracks", "videoTracks"] as const) {
  const lists = new WeakMap<HTMLMediaElement, unknown>();
  Object.defineProperty(HTMLMediaElement.prototype, prop, {
    configurable: true,
    get(this: HTMLMediaElement) {
      if (!lists.has(this)) {
        const t = new EventTarget();
        lists.set(this, Object.assign([], { addEventListener: t.addEventListener.bind(t), removeEventListener: t.removeEventListener.bind(t), getTrackById: () => null }));
      }
      return lists.get(this);
    },
  });
}

type Props = React.ComponentProps<typeof SharedFileView>;
function renderView(props: Partial<Props> & { mimeType?: string; displayName?: string } = {}) {
  const { mimeType = "application/pdf", displayName = "report.pdf", ...rest } = props;
  return render(
    <SharedFileView
      file={{ displayName, mimeType, size: BigInt(3 * 1024 * 1024) }}
      contentUrl="/api/s/tok123"
      allowDownload
      sharedBy={null}
      expiresAt={null}
      downloadsLeft={null}
      {...rest}
    />,
  );
}

describe("<SharedFileView>", () => {
  it("shows name, size and type with a download link", () => {
    renderView();
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.getByText("3 MB · application/pdf")).toBeInTheDocument();
    const download = screen.getByRole("link", { name: "Download" });
    expect(download).toHaveAttribute("href", "/api/s/tok123");
    expect(download).toHaveAttribute("rel", "nofollow");
  });

  it("shows sharer, expiry and remaining downloads", () => {
    const expiresAt = new Date("2027-03-01T00:00:00.000Z");
    renderView({ sharedBy: "Ana Lima", expiresAt, downloadsLeft: 2 });
    expect(screen.getByText("Shared by Ana Lima")).toBeInTheDocument();
    expect(screen.getByText(`Expires ${formatDate(expiresAt.toISOString())}`)).toBeInTheDocument();
    expect(screen.getByText("2 downloads left")).toBeInTheDocument();
    expect(screen.queryByText("View only")).not.toBeInTheDocument();
  });

  it("uses the singular for the last download", () => {
    renderView({ downloadsLeft: 1 });
    expect(screen.getByText("1 download left")).toBeInTheDocument();
  });

  it("is view-only without downloads: no link, no count, and the PDF toolbar hidden", () => {
    renderView({ allowDownload: false, downloadsLeft: 3 });
    expect(screen.getByText("View only")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Download" })).not.toBeInTheDocument();
    expect(screen.queryByText(/downloads? left/)).not.toBeInTheDocument();
    expect(screen.getByTitle("report.pdf")).toHaveAttribute("src", "/api/s/tok123?preview=1#toolbar=0");
  });

  it("keeps the PDF toolbar when downloads are allowed", () => {
    renderView();
    const frame = screen.getByTitle("report.pdf");
    expect(frame).toHaveAttribute("src", "/api/s/tok123?preview=1");
    expect(frame).not.toHaveAttribute("sandbox");
  });

  it("sandboxes text previews", () => {
    renderView({ mimeType: "text/plain; charset=utf-8", displayName: "notes.txt" });
    const frame = screen.getByTitle("notes.txt");
    expect(frame).toHaveAttribute("sandbox", "");
    expect(frame).toHaveAttribute("src", "/api/s/tok123?preview=1");
  });

  it("appends preview=1 to a folder-file URL that already has a query", () => {
    renderView({ mimeType: "image/png", displayName: "cat.png", contentUrl: "/api/s/tok123?file=f%201" });
    expect(screen.getByRole("img", { name: "cat.png" })).toHaveAttribute("src", "/api/s/tok123?file=f%201&preview=1");
    expect(screen.getByRole("link", { name: "Download" })).toHaveAttribute("href", "/api/s/tok123?file=f%201");
  });

  it("plays video and audio inline", () => {
    const { container, unmount } = renderView({ mimeType: "video/mp4", displayName: "clip.mp4" });
    expect(container.querySelector("video")).toHaveAttribute("src", "/api/s/tok123?preview=1");
    unmount();
    const audio = renderView({ mimeType: "audio/mpeg", displayName: "song.mp3" });
    expect(audio.container.querySelector("audio")).toHaveAttribute("aria-label", "song.mp3");
  });

  it("explains when a file can be neither previewed nor downloaded", () => {
    renderView({ mimeType: "application/zip", displayName: "a.zip", allowDownload: false });
    expect(screen.getByText("This file type cannot be previewed, and the owner has turned off downloads.")).toBeInTheDocument();
  });

  it("offers only the download for non-previewable files when allowed", () => {
    const { container } = renderView({ mimeType: "application/zip", displayName: "a.zip" });
    expect(container.querySelector("iframe, img, video, audio")).toBeNull();
    expect(screen.getByRole("link", { name: "Download" })).toBeInTheDocument();
    expect(screen.queryByText(/cannot be previewed/)).not.toBeInTheDocument();
  });
});
