import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { ReplaceFileDialog } from "@/components/replace-file-dialog";
import { setup } from "../helpers/components-render";
import { FakeXhr } from "../helpers/components-xhr";

vi.mock("sonner", () => import("../helpers/components-sonner"));

beforeEach(() => {
  vi.clearAllMocks();
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => vi.unstubAllGlobals());

function renderDialog() {
  const onOpenChange = vi.fn();
  const onSuccess = vi.fn();
  const utils = setup(<ReplaceFileDialog isOpen onOpenChange={onOpenChange} fileId="f1" fileName="report.pdf" onSuccess={onSuccess} />);
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  return { onOpenChange, onSuccess, input, ...utils };
}
const newFile = () => new File([new Uint8Array(1024 * 1024)], "v2.pdf", { type: "application/pdf" });

describe("<ReplaceFileDialog>", () => {
  it("warns about the replacement and requires a file", () => {
    renderDialog();
    expect(screen.getByRole("dialog", { name: "Upload a new version" })).toHaveTextContent(
      "You are about to upload new content for report.pdf",
    );
    expect(screen.getByRole("button", { name: "Replace content" })).toBeDisabled();
  });

  it("uploads the new content with PUT, shows progress and succeeds on 200", async () => {
    const { user, input, onOpenChange, onSuccess } = renderDialog();
    const f = newFile();
    await user.upload(input, f);
    expect(screen.getByText("v2.pdf")).toBeInTheDocument();
    expect(screen.getByText("1.00 MB")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Replace content" }));
    const xhr = FakeXhr.last;
    expect(xhr.method).toBe("PUT");
    expect(xhr.url).toBe("/api/files/f1/replace");
    expect(xhr.headers).toEqual({ "Content-Length": String(f.size), "Content-Type": "application/pdf" });
    expect(xhr.body).toBe(f);
    expect(screen.getByRole("button", { name: "Uploading..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    xhr.progress(3, 4);
    expect(screen.getByText("75%")).toBeInTheDocument();
    xhr.respond(200, {});
    expect(toast.success).toHaveBeenCalledWith("File content replaced successfully");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onSuccess).toHaveBeenCalled();
  });

  it("shows the server error message", async () => {
    const { user, input, onSuccess } = renderDialog();
    await user.upload(input, newFile());
    await user.click(screen.getByRole("button", { name: "Replace content" }));
    FakeXhr.last.respond(423, { code: "READ_ONLY", message: "File is read-only" });
    expect(toast.error).toHaveBeenCalledWith("File is read-only");
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Replace content" })).toBeEnabled();
  });

  it("falls back to a generic message and reports network errors", async () => {
    const { user, input } = renderDialog();
    await user.upload(input, newFile());
    await user.click(screen.getByRole("button", { name: "Replace content" }));
    FakeXhr.last.respond(500, "oops");
    expect(toast.error).toHaveBeenCalledWith("Failed to replace file content");
    await user.click(screen.getByRole("button", { name: "Replace content" }));
    FakeXhr.last.fail();
    expect(toast.error).toHaveBeenCalledWith("Network error during upload");
  });

  it("cancel resets and closes", async () => {
    const { user, input, onOpenChange } = renderDialog();
    await user.upload(input, newFile());
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() => expect(screen.queryByText("v2.pdf")).not.toBeInTheDocument());
  });
});
