import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { RequestUploadForm } from "@/app/s/[token]/request-upload-form";
import { setup } from "../../../../helpers/components-render";
import { FakeXhr } from "../../../../helpers/components-xhr";

beforeEach(() => {
  FakeXhr.reset();
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
});
afterEach(() => vi.unstubAllGlobals());

const MB = 1024 * 1024;
const file = (name: string, size = 10, type = "application/pdf") => new File([new Uint8Array(size)], name, { type });

type Props = React.ComponentProps<typeof RequestUploadForm>;
function renderForm(props: Partial<Props> = {}) {
  return setup(<RequestUploadForm token="req tok/1" maxBytes={5 * MB} allowedExtensions={[]} uploadsLeft={null} {...props} />);
}
const fileInput = () => document.getElementById("request-files") as HTMLInputElement;
const items = () => within(screen.getByRole("list")).getAllByRole("listitem");
const dropZone = () => screen.getByText(/Drop files here|reached its upload limit/).closest("label")!;
function drop(files: File[]) {
  fireEvent.drop(dropZone(), { dataTransfer: { files, types: ["Files"] } });
}

describe("<RequestUploadForm>", () => {
  it("describes the limits", () => {
    renderForm({ allowedExtensions: ["pdf", "docx"], uploadsLeft: 3 });
    expect(screen.getByText("Drop files here or tap to choose")).toBeInTheDocument();
    expect(screen.getByText("Up to 5 MB per file · pdf, docx · 3 uploads left")).toBeInTheDocument();
    expect(fileInput()).toHaveAttribute("accept", ".pdf,.docx");
    expect(fileInput()).toHaveAttribute("multiple");
    expect(screen.getByLabelText("Your name (optional)")).toHaveAttribute("maxLength", "80");
  });

  it("uploads a picked file with name headers and reports progress", async () => {
    const { user } = renderForm();
    await user.type(screen.getByLabelText("Your name (optional)"), "  Dana Ö  ");
    await user.upload(fileInput(), file("Q3 report.pdf", 2048));

    const xhr = FakeXhr.last;
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/api/s/req%20tok%2F1/upload");
    expect(xhr.headers).toEqual({
      "Content-Type": "application/pdf",
      "X-Display-Name": encodeURIComponent("Q3 report.pdf"),
      "X-Uploader-Name": encodeURIComponent("Dana Ö"),
    });
    expect((xhr.body as File).name).toBe("Q3 report.pdf");
    expect(screen.getByRole("button", { name: /Uploading…/ })).toBeDisabled();
    expect(screen.getByLabelText("Your name (optional)")).toBeDisabled();

    xhr.progress(512, 2048);
    // components/ui/progress does not forward `value` to Radix, so the bar
    // exposes no aria-valuenow; the indicator offset carries the percentage.
    const indicator = items()[0].querySelector<HTMLElement>('[data-slot="progress-indicator"]')!;
    expect(indicator.style.transform).toBe("translateX(-75%)");

    xhr.respond(201, { id: "f1" });
    await waitFor(() => expect(screen.getByText(/Thanks! Uploaded files go straight to the owner/)).toBeInTheDocument());
    expect(items()[0]).toHaveTextContent("Q3 report.pdf");
    expect(items()[0]).toHaveTextContent("2 KB");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(fileInput().value).toBe("");
  });

  it("omits the uploader header when no name is given and defaults the content type", async () => {
    const { user } = renderForm();
    await user.upload(fileInput(), file("data.bin", 10, ""));
    expect(FakeXhr.last.headers["X-Uploader-Name"]).toBeUndefined();
    expect(FakeXhr.last.headers["Content-Type"]).toBe("application/octet-stream");
  });

  it("uploads several files one after another", async () => {
    const { user } = renderForm();
    await user.upload(fileInput(), [file("a.pdf"), file("b.pdf")]);
    expect(FakeXhr.instances).toHaveLength(1);
    FakeXhr.last.respond(201);
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(2));
    expect(FakeXhr.last.headers["X-Display-Name"]).toBe("b.pdf");
    FakeXhr.last.respond(201);
    await waitFor(() => expect(screen.queryByRole("button", { name: /Uploading…/ })).not.toBeInTheDocument());
  });

  it("rejects empty, oversized and disallowed files before uploading", async () => {
    renderForm({ maxBytes: 1024, allowedExtensions: ["pdf"] });
    drop([file("empty.pdf", 0), file("big.pdf", 2048), file("notes.txt", 10), file("noext", 10), file("ok.PDF", 10)]);
    await waitFor(() => expect(items()).toHaveLength(5));
    expect(items()[0]).toHaveTextContent("The file is empty");
    expect(items()[1]).toHaveTextContent("Larger than 1 KB");
    expect(items()[2]).toHaveTextContent("Allowed types: pdf");
    expect(items()[3]).toHaveTextContent("Allowed types: pdf");
    // Extension matching is case-insensitive.
    expect(FakeXhr.instances).toHaveLength(1);
    expect(FakeXhr.last.headers["X-Display-Name"]).toBe("ok.PDF");
    FakeXhr.last.respond(201);
    await waitFor(() => expect(screen.getByText(/Thanks!/)).toBeInTheDocument());
  });

  it("shows the server's error message, or a generic one", async () => {
    renderForm();
    drop([file("a.pdf"), file("b.pdf"), file("c.pdf")]);
    FakeXhr.last.respond(413, { message: "File exceeds the request limit" });
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(2));
    FakeXhr.last.respond(500, "<html>oops</html>");
    await waitFor(() => expect(FakeXhr.instances).toHaveLength(3));
    FakeXhr.last.fail();
    await waitFor(() => expect(screen.queryByRole("button", { name: /Uploading…/ })).not.toBeInTheDocument());
    expect(items()[0]).toHaveTextContent("File exceeds the request limit");
    expect(items()[1]).toHaveTextContent("Upload failed");
    expect(items()[2]).toHaveTextContent("Network error");
    expect(screen.queryByText(/Thanks!/)).not.toBeInTheDocument();
  });

  it("stops at the upload limit and closes the drop zone", async () => {
    renderForm({ uploadsLeft: 1 });
    drop([file("a.pdf"), file("b.pdf")]);
    FakeXhr.last.respond(201);
    await waitFor(() => expect(items()[1]).toHaveTextContent("Upload limit reached"));
    expect(FakeXhr.instances).toHaveLength(1);
    expect(screen.getByText("This link has reached its upload limit")).toBeInTheDocument();
    expect(fileInput()).toBeDisabled();
    expect(screen.getByText(/0 uploads left/)).toBeInTheDocument();

    drop([file("c.pdf")]);
    expect(items()).toHaveLength(2);
  });

  it("does not count failed uploads against the limit", async () => {
    renderForm({ uploadsLeft: 2 });
    drop([file("a.pdf")]);
    FakeXhr.last.respond(500, { message: "Storage unavailable" });
    await waitFor(() => expect(items()[0]).toHaveTextContent("Storage unavailable"));
    expect(screen.getByText(/2 uploads left/)).toBeInTheDocument();
  });

  it("uses the singular for one upload left", () => {
    renderForm({ uploadsLeft: 1 });
    expect(screen.getByText(/· 1 upload left/)).toBeInTheDocument();
  });

  it("starts closed when no uploads are left", () => {
    renderForm({ uploadsLeft: 0 });
    expect(screen.getByText("This link has reached its upload limit")).toBeInTheDocument();
    expect(fileInput()).toBeDisabled();
  });

  it("highlights the drop zone while dragging", () => {
    renderForm();
    fireEvent.dragOver(dropZone());
    expect(dropZone()).toHaveClass("border-primary");
    fireEvent.dragLeave(dropZone());
    expect(dropZone()).not.toHaveClass("border-primary");
  });
});
