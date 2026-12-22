import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { authClient } from "@/lib/auth-client";
import { AvatarUploader } from "@/components/avatar-uploader";
import { routerMock } from "../helpers/next-runtime";
import { deferred, setup } from "../helpers/components-render";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ authClient: { getSession: vi.fn() } }));

const fetchMock = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(authClient.getSession).mockResolvedValue({ data: null, error: null } as never);
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function fileInput(container: HTMLElement) {
  return container.querySelector('input[type="file"]') as HTMLInputElement;
}

describe("<AvatarUploader>", () => {
  it("shows initials and only a change button when there is no image", () => {
    setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    expect(screen.getByText("AL")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Upload picture" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
  });

  it("accepts only image types", () => {
    const { container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    expect(fileInput(container)).toHaveAttribute("accept", "image/png,image/jpeg,image/webp,image/gif,image/avif");
  });

  it("change button opens the file picker", async () => {
    const { user, container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    const click = vi.spyOn(fileInput(container), "click");
    await user.click(screen.getByRole("button", { name: "Upload picture" }));
    expect(click).toHaveBeenCalled();
  });

  it("uploads the raw bytes with their content type, then refreshes the session", async () => {
    const pending = deferred<Response>();
    fetchMock.mockReturnValue(pending.promise);
    const { user, container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    const file = new File([new Uint8Array([137, 80, 78, 71])], "me.png", { type: "image/png" });
    await user.upload(fileInput(container), file);

    expect(fetchMock).toHaveBeenCalledWith("/api/account/avatar", {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: file,
    });
    expect(screen.getByRole("button", { name: "Upload picture" })).toBeDisabled();

    pending.resolve(json(200, { image: "/api/avatars/u1?v=2" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Profile picture updated"));
    expect(authClient.getSession).toHaveBeenCalledWith({ query: { disableCookieCache: true } });
    await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: "Change picture" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });

  it("rejects images over 5 MB without uploading", async () => {
    const { user, container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    const big = new File([new Uint8Array(5 * 1024 * 1024 + 1)], "big.png", { type: "image/png" });
    await user.upload(fileInput(container), big);
    expect(toast.error).toHaveBeenCalledWith("Image must be 5 MB or smaller");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("toasts the server message when the upload is refused", async () => {
    fetchMock.mockResolvedValue(json(400, { code: "BAD_REQUEST", message: "Unsupported image type" }));
    const { user, container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    await user.upload(fileInput(container), new File(["x"], "a.gif", { type: "image/gif" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Unsupported image type"));
    expect(routerMock.refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Upload picture" })).toBeEnabled());
  });

  it("uses a generic message when the error body is not JSON", async () => {
    fetchMock.mockResolvedValue(new Response("oops", { status: 500 }));
    const { user, container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    await user.upload(fileInput(container), new File(["x"], "a.png", { type: "image/png" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Upload failed"));
  });

  it("toasts a network failure", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const { user, container } = setup(<AvatarUploader image={null} name="Alice" initials="AL" />);
    await user.upload(fileInput(container), new File(["x"], "a.png", { type: "image/png" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to fetch"));
  });

  it("removes the current picture", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const { user } = setup(<AvatarUploader image="/api/avatars/u1" name="Alice" initials="AL" />);
    expect(screen.getByRole("button", { name: "Change picture" })).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Remove" }));
    expect(fetchMock).toHaveBeenCalledWith("/api/account/avatar", { method: "DELETE" });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Profile picture removed"));
    expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Upload picture" })).toBeEnabled());
    await waitFor(() => expect(routerMock.refresh).toHaveBeenCalled());
  });

  it("keeps the picture and toasts when removal fails", async () => {
    fetchMock.mockResolvedValue(json(500, { code: "INTERNAL", message: "x" }));
    const { user } = setup(<AvatarUploader image="/api/avatars/u1" name="Alice" initials="AL" />);
    await user.click(screen.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to remove picture"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled());
    expect(routerMock.refresh).not.toHaveBeenCalled();
  });
});
