import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { leaveShare } from "@/actions/roles";
import { SharedClient } from "@/app/(app)/shared/shared-client";
import { formatDate } from "@/lib/format";
import type { SharedByMeEntry, SharedFolderEntry, SharedWithMeEntry } from "@/lib/api/types";
import { deferred, fail, ok, setup } from "../../../../helpers/components-render";

vi.mock("sonner", () => import("../../../../helpers/components-sonner"));
vi.mock("@/actions/roles", () => ({ leaveShare: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

const now = () => new Date().toISOString();
function withMe(over: Partial<SharedWithMeEntry> & { fileId: string }): SharedWithMeEntry {
  return {
    displayName: `${over.fileId}.pdf`,
    mimeType: "application/pdf",
    size: "2048",
    role: "VIEWER",
    expiresAt: null,
    sharedAt: now(),
    sharedBy: "Bo Chen",
    owner: "Bo Chen",
    viaGroup: null,
    ...over,
  };
}
function byMe(over: Partial<SharedByMeEntry> & { fileId: string }): SharedByMeEntry {
  return { displayName: `${over.fileId}.docx`, mimeType: "application/msword", size: "1024", people: 0, groups: 0, activeLinks: 0, updatedAt: now(), ...over };
}
function folder(over: Partial<SharedFolderEntry> & { path: string; name: string }): SharedFolderEntry {
  return { role: "VIEWER", viaGroup: null, sharedBy: null, owner: null, expiresAt: null, ...over };
}

const rowFor = (name: string) => screen.getByTitle(name).closest("tr")!;

describe("<SharedClient>", () => {
  it("shows counts on the tabs and empty states", async () => {
    const { user } = setup(<SharedClient withMe={[]} byMe={[]} folders={[]} />);
    expect(screen.getByRole("tab", { name: "With me 0" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Nothing has been shared with you yet.")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "By me 0" }));
    expect(screen.getByText("You are not sharing any files.")).toBeInTheDocument();
  });

  it("lists files shared with me, linking to each file, with role labels", () => {
    const expiresAt = "2027-01-15T00:00:00.000Z";
    setup(
      <SharedClient
        withMe={[
          withMe({ fileId: "f1", role: "EDITOR", expiresAt }),
          withMe({ fileId: "f2", role: "ADMIN", viaGroup: "Finance", sharedBy: null, owner: "Cy Diaz" }),
          withMe({ fileId: "f3", role: "GUEST", sharedBy: null, owner: null }),
        ]}
        byMe={[]}
        folders={[]}
      />,
    );
    expect(screen.getByRole("tab", { name: "With me 3" })).toBeInTheDocument();
    const r1 = rowFor("f1.pdf");
    expect(within(r1).getByRole("link", { name: /f1\.pdf/ })).toHaveAttribute("href", "/files/f1");
    expect(r1).toHaveTextContent("Editor");
    expect(r1).toHaveTextContent(`until ${formatDate(expiresAt)}`);
    expect(r1).toHaveTextContent("Bo Chen");
    expect(r1).toHaveTextContent("2 KB");

    const r2 = rowFor("f2.pdf");
    expect(r2).toHaveTextContent("Manager");
    expect(r2).toHaveTextContent("Finance");
    expect(r2).toHaveTextContent("Cy Diaz"); // owner when sharer unknown

    const r3 = rowFor("f3.pdf");
    expect(r3).toHaveTextContent("Viewer");
    expect(r3).toHaveTextContent("—");
  });

  it("offers Leave only for direct shares, not group shares", () => {
    setup(<SharedClient withMe={[withMe({ fileId: "f1" }), withMe({ fileId: "f2", viaGroup: "Ops" })]} byMe={[]} folders={[]} />);
    expect(screen.getByRole("button", { name: "Remove f1.pdf from my shared files" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove f2.pdf from my shared files" })).not.toBeInTheDocument();
  });

  it("leaves a direct share and updates the count", async () => {
    vi.mocked(leaveShare).mockResolvedValue(ok({ success: true }) as never);
    const { user } = setup(<SharedClient withMe={[withMe({ fileId: "f1" }), withMe({ fileId: "f2" })]} byMe={[]} folders={[]} />);
    await user.click(screen.getByRole("button", { name: "Remove f1.pdf from my shared files" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Removed "f1.pdf" from your shared files'));
    expect(leaveShare).toHaveBeenCalledWith({ fileId: "f1" });
    expect(screen.queryByTitle("f1.pdf")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "With me 1" })).toBeInTheDocument();
  });

  it("disables Leave buttons while leaving", async () => {
    const pending = deferred<Awaited<ReturnType<typeof leaveShare>>>();
    vi.mocked(leaveShare).mockReturnValue(pending.promise);
    const { user } = setup(<SharedClient withMe={[withMe({ fileId: "f1" }), withMe({ fileId: "f2" })]} byMe={[]} folders={[]} />);
    await user.click(screen.getByRole("button", { name: "Remove f1.pdf from my shared files" }));
    expect(screen.getByRole("button", { name: "Remove f2.pdf from my shared files" })).toBeDisabled();
    pending.resolve(ok({ success: true }) as never);
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove f2.pdf from my shared files" })).toBeEnabled());
  });

  it("keeps the row and toasts when leaving fails", async () => {
    vi.mocked(leaveShare).mockResolvedValue(fail("NOT_FOUND", "Share not found"));
    const { user } = setup(<SharedClient withMe={[withMe({ fileId: "f1" })]} byMe={[]} folders={[]} />);
    await user.click(screen.getByRole("button", { name: "Remove f1.pdf from my shared files" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Share not found"));
    expect(screen.getByTitle("f1.pdf")).toBeInTheDocument();
  });

  it("shows shared folders as links into the file browser", () => {
    setup(
      <SharedClient
        withMe={[]}
        byMe={[]}
        folders={[
          folder({ path: "/team/q3", name: "q3", role: "EDITOR", viaGroup: "Finance", owner: "Bo Chen", expiresAt: "2027-02-01T00:00:00.000Z" }),
          // @ts-expect-error -- outside the generated Role enum on purpose: a newer API may send it
          folder({ path: "/archive", name: "archive", role: "CUSTOM" }),
        ]}
      />,
    );
    const q3 = screen.getByRole("link", { name: /q3/ });
    expect(q3).toHaveAttribute("href", "/files?folderPath=%2Fteam%2Fq3");
    expect(q3).toHaveTextContent(`Editor · via Finance · Bo Chen · until ${formatDate("2027-02-01T00:00:00.000Z")}`);
    // Unknown roles fall back to the raw value.
    expect(screen.getByRole("link", { name: /archive/ })).toHaveTextContent("CUSTOM");
  });

  it("filters files and folders by name across both tabs", async () => {
    const { user } = setup(
      <SharedClient
        withMe={[withMe({ fileId: "budget" }), withMe({ fileId: "notes" })]}
        byMe={[byMe({ fileId: "budget-plan", people: 1 }), byMe({ fileId: "memo", people: 1 })]}
        folders={[folder({ path: "/budget", name: "Budget" }), folder({ path: "/misc", name: "misc" })]}
      />,
    );
    await user.type(screen.getByRole("textbox", { name: "Filter shared files by name" }), "  BUDGET ");
    expect(screen.getByTitle("budget.pdf")).toBeInTheDocument();
    expect(screen.queryByTitle("notes.pdf")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Budget/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /misc/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "By me 2" }));
    expect(screen.getByTitle("budget-plan.docx")).toBeInTheDocument();
    expect(screen.queryByTitle("memo.docx")).not.toBeInTheDocument();
  });

  it("summarises outgoing shares with pluralised people, groups and links", async () => {
    const { user } = setup(
      <SharedClient
        withMe={[]}
        byMe={[
          byMe({ fileId: "a", people: 1, groups: 2, activeLinks: 1 }),
          byMe({ fileId: "b", people: 3, groups: 1, activeLinks: 0 }),
        ]}
        folders={[]}
      />,
    );
    await user.click(screen.getByRole("tab", { name: "By me 2" }));
    const a = rowFor("a.docx");
    expect(within(a).getByRole("link", { name: /a\.docx/ })).toHaveAttribute("href", "/files/a");
    expect(within(a).getAllByText("1 person").length).toBeGreaterThan(0);
    expect(within(a).getAllByText("2 groups").length).toBeGreaterThan(0);
    expect(within(a).getAllByText("1 link").length).toBeGreaterThan(0);
    const b = rowFor("b.docx");
    expect(within(b).getAllByText("3 people").length).toBeGreaterThan(0);
    expect(within(b).getAllByText("1 group").length).toBeGreaterThan(0);
    expect(b).not.toHaveTextContent("link");
  });
});
