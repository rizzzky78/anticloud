import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import {
  EXPIRY_PRESETS,
  LinkControlsFields,
  controlsToPayload,
  emptyControls,
  type LinkControlsState,
  type LinkKind,
} from "@/components/share-link-controls";
import { setup } from "../helpers/components-render";

function Harness({
  kind,
  initial,
  onState,
  ...rest
}: {
  kind: LinkKind;
  initial?: Partial<LinkControlsState>;
  onState: (s: LinkControlsState) => void;
} & Partial<React.ComponentProps<typeof LinkControlsFields>>) {
  const [state, setState] = useState<LinkControlsState>({ ...emptyControls(kind), ...initial });
  return (
    <LinkControlsFields
      kind={kind}
      idPrefix="t"
      state={state}
      onChange={(s) => {
        setState(s);
        onState(s);
      }}
      {...rest}
    />
  );
}

describe("emptyControls", () => {
  it("defaults to 7 days for links and 30 days for upload requests", () => {
    expect(emptyControls("FILE").expiry).toBe("7d");
    expect(emptyControls("FOLDER").expiry).toBe("7d");
    expect(emptyControls("REQUEST").expiry).toBe("30d");
    expect(emptyControls("FILE").allowDownload).toBe(true);
  });
});

describe("controlsToPayload", () => {
  it("builds a file-link payload with relative expiry, trimmed label and limits", () => {
    const before = Date.now();
    const out = controlsToPayload(
      { ...emptyControls("FILE"), label: `  ${"x".repeat(100)}  `, maxViews: " 10 ", maxDownloads: "", allowDownload: false },
      "FILE",
    );
    expect(out.label).toBe("x".repeat(80));
    expect(Date.parse(out.expiresAt as string)).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(out).toMatchObject({ password: "", maxViews: 10, maxDownloads: null, allowDownload: false });
    expect(out).not.toHaveProperty("maxUploads");
  });

  it("maps 'never' to a null expiry and every preset to its duration", () => {
    expect(controlsToPayload({ ...emptyControls("FILE"), expiry: "never" }, "FILE").expiresAt).toBeNull();
    for (const p of EXPIRY_PRESETS.filter((p) => p.ms)) {
      const before = Date.now();
      const at = Date.parse(controlsToPayload({ ...emptyControls("FILE"), expiry: p.value }, "FILE").expiresAt as string);
      expect(at - before).toBeGreaterThanOrEqual(p.ms!);
      expect(at - Date.now()).toBeLessThanOrEqual(p.ms!);
    }
  });

  it("rejects short passwords and out-of-range limits with user-facing messages", () => {
    expect(() => controlsToPayload({ ...emptyControls("FILE"), password: "abc" }, "FILE")).toThrow(
      "Password must be at least 4 characters",
    );
    expect(() => controlsToPayload({ ...emptyControls("FILE"), maxViews: "0" }, "FILE")).toThrow(
      `Open limit must be a whole number between 1 and ${(100_000).toLocaleString()}`,
    );
    expect(() => controlsToPayload({ ...emptyControls("FILE"), maxDownloads: "1.5" }, "FILE")).toThrow(
      "Download limit must be a whole number",
    );
    expect(() => controlsToPayload({ ...emptyControls("FILE"), maxViews: "100001" }, "FILE")).toThrow();
    expect(() => controlsToPayload({ ...emptyControls("REQUEST"), maxUploadMb: "2049" }, "REQUEST")).toThrow(
      `Max file size must be a whole number between 1 and ${(2048).toLocaleString()}`,
    );
    expect(() => controlsToPayload({ ...emptyControls("REQUEST"), maxUploads: "abc" }, "REQUEST")).toThrow(
      "Upload limit must be a whole number",
    );
  });

  it("builds an upload-request payload with normalized extensions", () => {
    const out = controlsToPayload(
      { ...emptyControls("REQUEST"), maxUploads: "5", maxUploadMb: "2048", allowedTypes: " .PDF, docx;; ..JPG  png" },
      "REQUEST",
    );
    expect(out).toMatchObject({ maxUploads: 5, maxUploadMb: 2048, allowedExtensions: ["pdf", "docx", "jpg", "png"] });
    expect(out).not.toHaveProperty("maxViews");
    expect(out).not.toHaveProperty("allowDownload");
  });

  it("rejects malformed file types", () => {
    expect(() => controlsToPayload({ ...emptyControls("REQUEST"), allowedTypes: "pdf, tar.gz" }, "REQUEST")).toThrow(
      "File types must be extensions like pdf, jpg or docx",
    );
  });

  it("when editing, omits kept expiry and an untouched password but sends an explicit clear", () => {
    const keep = controlsToPayload({ ...emptyControls("FILE"), expiry: "keep" }, "FILE", true);
    expect(keep).not.toHaveProperty("expiresAt");
    expect(keep).not.toHaveProperty("password");
    const cleared = controlsToPayload({ ...emptyControls("FILE"), expiry: "keep", clearPassword: true }, "FILE", true);
    expect(cleared.password).toBe("");
    const changed = controlsToPayload({ ...emptyControls("FILE"), expiry: "keep", password: "newpass" }, "FILE", true);
    expect(changed.password).toBe("newpass");
  });
});

describe("<LinkControlsFields>", () => {
  it("renders link fields and edits them", async () => {
    const onState = vi.fn();
    const { user } = setup(<Harness kind="FILE" onState={onState} />);
    expect(screen.getByLabelText("Password (optional)")).toHaveAttribute("placeholder", "At least 4 characters");
    expect(screen.queryByLabelText("Upload limit")).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Label (optional)"), "Vendor");
    await user.type(screen.getByLabelText("Open limit"), "3");
    await user.type(screen.getByLabelText("Download limit"), "2");
    await user.type(screen.getByLabelText("Password (optional)"), "pass");
    expect(onState).toHaveBeenLastCalledWith(
      expect.objectContaining({ label: "Vendor", maxViews: "3", maxDownloads: "2", password: "pass" }),
    );
  });

  it("view-only disables the download limit", async () => {
    const onState = vi.fn();
    const { user } = setup(<Harness kind="FILE" onState={onState} />);
    const toggle = screen.getByRole("switch", { name: /Allow downloads/ });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    expect(toggle).not.toBeChecked();
    expect(screen.getByLabelText("Download limit")).toBeDisabled();
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ allowDownload: false }));
  });

  it("picks an expiry preset", async () => {
    const onState = vi.fn();
    const { user } = setup(<Harness kind="FILE" onState={onState} />);
    const trigger = screen.getByRole("combobox");
    expect(trigger).toHaveTextContent("7 days from now");
    await user.click(trigger);
    expect(screen.queryByRole("option", { name: "Keep current expiry" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("option", { name: "Never expires" }));
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ expiry: "never" }));
  });

  it("renders upload-request fields", async () => {
    const onState = vi.fn();
    const { user } = setup(<Harness kind="REQUEST" onState={onState} />);
    expect(screen.getByLabelText("What are you asking for? (optional)")).toBeInTheDocument();
    expect(screen.getByText("Accept uploads for")).toBeInTheDocument();
    expect(screen.queryByLabelText("Open limit")).not.toBeInTheDocument();
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    await user.type(screen.getByLabelText("Upload limit"), "4");
    await user.type(screen.getByLabelText("Max file size (MB)"), "10");
    await user.type(screen.getByLabelText("Allowed file types (optional)"), "pdf");
    expect(onState).toHaveBeenLastCalledWith(
      expect.objectContaining({ maxUploads: "4", maxUploadMb: "10", allowedTypes: "pdf" }),
    );
  });

  it("editing a protected link offers keep-expiry and remove-password", async () => {
    const onState = vi.fn();
    const { user } = setup(
      <Harness kind="FILE" onState={onState} initial={{ expiry: "keep" }} editing={{ hasPassword: true }} />,
    );
    expect(screen.getByRole("combobox")).toHaveTextContent("Keep current expiry");
    const pw = screen.getByLabelText("New password (optional)");
    expect(pw).toHaveAttribute("placeholder", "Leave empty to keep");
    await user.type(pw, "abcd");
    await user.click(screen.getByRole("switch", { name: "Remove password" }));
    expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ clearPassword: true, password: "" }));
    expect(pw).toBeDisabled();
    expect(pw).toHaveValue("");
  });

  it("hides label and open limit when asked, and disables everything when disabled", () => {
    setup(<Harness kind="FILE" onState={vi.fn()} hideLabel hideViewLimit disabled />);
    expect(screen.queryByLabelText("Label (optional)")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Open limit")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Password (optional)")).toBeDisabled();
    expect(screen.getByRole("switch")).toBeDisabled();
    expect(screen.getByRole("combobox")).toBeDisabled();
  });
});
