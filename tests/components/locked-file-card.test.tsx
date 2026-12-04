import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { LockedFileCard } from "@/components/locked-file-card";

vi.mock("@/actions/file-config", () => ({ unlockFile: vi.fn() }));

describe("<LockedFileCard>", () => {
  it("shows the file name, size and type with the unlock form", () => {
    render(
      <LockedFileCard file={{ id: "f1", displayName: "salaries-2026.xlsx", mimeType: "application/vnd.ms-excel", size: "1572864" }} />,
    );
    expect(screen.getByText("salaries-2026.xlsx")).toBeInTheDocument();
    expect(screen.getByText("1.5 MB · application/vnd.ms-excel")).toBeInTheDocument();
    // UnlockForm (covered in unlock-form.test.tsx) is rendered for this file.
    expect(screen.getByRole("button", { name: /unlock/i })).toBeInTheDocument();
  });
});
