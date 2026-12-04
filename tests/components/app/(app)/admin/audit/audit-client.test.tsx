import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { getAuditLogs } from "@/actions/audit";
import { AuditClient } from "@/app/(app)/admin/audit/audit-client";
import { deferred, fail, ok, setup } from "../../../../../helpers/components-render";

vi.mock("sonner", () => import("../../../../../helpers/components-sonner"));
vi.mock("@/actions/audit", () => ({ getAuditLogs: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

type Log = React.ComponentProps<typeof AuditClient>["initialLogs"][number];
function log(over: Partial<Log> & { id: string }): Log {
  return {
    actorId: "u1",
    actor: { id: "u1", name: "Ana Lima", email: "ana@example.com", username: "ana", image: null },
    action: "file.upload",
    targetType: "file",
    targetId: "f-0123456789abcdef0123",
    ip: "203.0.113.7",
    metadata: { size: 2048, name: "report.pdf" },
    createdAt: "2026-12-01T10:00:00.000Z",
    ...over,
  };
}

const ACTIONS = ["file.upload", "file.soft_delete", "user.sign_in"];
function renderAudit(logs: Log[] = [log({ id: "l1" })], total = logs.length, totalPages = 1) {
  return setup(<AuditClient initialLogs={logs} initialTotal={total} initialTotalPages={totalPages} initialActionTypes={ACTIONS} />);
}
const page = (logs: Log[], total: number, totalPages: number) => ok({ logs, total, totalPages }) as never;

describe("<AuditClient>", () => {
  it("renders each entry with actor, action, truncated target and IP", () => {
    renderAudit([
      log({ id: "l1" }),
      log({ id: "l2", actor: { id: "u2", name: "Bo", email: "bo.chen@example.com", username: null, image: null }, targetType: null, targetId: "short", ip: null }),
      log({ id: "l3", actor: null, actorId: null, targetId: null, action: "share.open" }),
    ]);
    const rows = screen.getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Ana Lima");
    expect(rows[0]).toHaveTextContent("@ana");
    expect(rows[0]).toHaveTextContent("file.upload");
    expect(within(rows[0]).getByTitle("f-0123456789abcdef0123")).toHaveTextContent("file:f-0123456789abcdef...");
    expect(rows[0]).toHaveTextContent("203.0.113.7");
    expect(rows[0]).toHaveTextContent(new Date("2026-12-01T10:00:00.000Z").toLocaleString());

    expect(rows[1]).toHaveTextContent("@bo.chen"); // email local part without a username
    expect(within(rows[1]).getByTitle("short").textContent).toBe("short");

    expect(rows[2]).toHaveTextContent("Guest / System");
    expect(rows[2]).toHaveTextContent("—");
  });

  it("shows an empty state", () => {
    renderAudit([]);
    expect(screen.getByText("No audit logs found")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next page" })).not.toBeInTheDocument();
  });

  it("inspects an entry's metadata", async () => {
    const { user } = renderAudit([log({ id: "l1", metadata: { reason: "expired" } })]);
    await user.click(screen.getByRole("button", { name: "Inspect log entry" }));
    const dialog = await screen.findByRole("dialog", { name: "Inspect Metadata" });
    expect(dialog).toHaveTextContent("ID: l1");
    expect(dialog).toHaveTextContent("file.upload");
    expect(within(dialog).getByText(/"reason": "expired"/)).toBeInTheDocument();
  });

  it("applies every filter, trimming text and omitting blanks", async () => {
    vi.mocked(getAuditLogs).mockResolvedValue(page([log({ id: "l9", action: "file.soft_delete" })], 1, 1));
    const { user } = renderAudit();
    await user.type(screen.getByLabelText("Actor"), "  ana  ");
    await user.type(screen.getByLabelText("Target ID"), " f-1 ");
    await user.click(screen.getByRole("combobox", { name: "Action type" }));
    await user.click(screen.getByRole("option", { name: "file.soft_delete" }));
    await user.type(screen.getByLabelText("Start date"), "2026-11-01");
    await user.type(screen.getByLabelText("End date"), "2026-11-30");
    await user.click(screen.getByRole("button", { name: "Apply filters" }));

    await waitFor(() =>
      expect(getAuditLogs).toHaveBeenCalledWith({
        actorQuery: "ana",
        targetId: "f-1",
        action: "file.soft_delete",
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        page: 1,
        limit: 25,
      }),
    );
    await waitFor(() => expect(screen.getAllByText("file.soft_delete", { selector: "[data-slot=badge]" }).length).toBeGreaterThan(0));
  });

  it("sends no filters when all are blank", async () => {
    vi.mocked(getAuditLogs).mockResolvedValue(page([], 0, 0));
    const { user } = renderAudit();
    await user.type(screen.getByLabelText("Actor"), "   ");
    await user.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() =>
      expect(getAuditLogs).toHaveBeenCalledWith({
        actorQuery: undefined,
        targetId: undefined,
        action: undefined,
        startDate: undefined,
        endDate: undefined,
        page: 1,
        limit: 25,
      }),
    );
    expect(await screen.findByText("No audit logs found")).toBeInTheDocument();
  });

  it("shows loading rows and disables controls while searching", async () => {
    const pending = deferred<Awaited<ReturnType<typeof getAuditLogs>>>();
    vi.mocked(getAuditLogs).mockReturnValue(pending.promise);
    const { user } = renderAudit();
    await user.click(screen.getByRole("button", { name: "Apply filters" }));
    expect(screen.getByRole("button", { name: "Apply filters" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Clear" })).toBeDisabled();
    expect(document.querySelectorAll("tr.animate-pulse")).toHaveLength(5);
    pending.resolve(page([log({ id: "l1" })], 1, 1));
    await waitFor(() => expect(document.querySelectorAll("tr.animate-pulse")).toHaveLength(0));
  });

  it("toasts a failed search and keeps the current rows", async () => {
    vi.mocked(getAuditLogs).mockResolvedValue(fail("FORBIDDEN", "Admins only"));
    const { user } = renderAudit();
    await user.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Admins only"));
    // The transition settles after the toast; the previous rows come back.
    expect(await screen.findByText("Ana Lima")).toBeInTheDocument();
  });

  it("clears filters and reloads the first page", async () => {
    vi.mocked(getAuditLogs).mockResolvedValue(page([log({ id: "l1" })], 1, 1));
    const { user } = renderAudit();
    await user.type(screen.getByLabelText("Actor"), "ana");
    await user.click(screen.getByRole("combobox", { name: "Action type" }));
    await user.click(screen.getByRole("option", { name: "user.sign_in" }));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Filters cleared"));
    expect(getAuditLogs).toHaveBeenCalledWith({ page: 1, limit: 25 });
    expect(screen.getByLabelText("Actor")).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Action type" })).toHaveTextContent("All actions");
  });

  it("toasts when clearing fails", async () => {
    vi.mocked(getAuditLogs).mockResolvedValue(fail("INTERNAL", "Database unavailable"));
    const { user } = renderAudit();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Database unavailable"));
  });

  it("paginates with the current filters", async () => {
    const first = Array.from({ length: 25 }, (_, i) => log({ id: `a${i}` }));
    vi.mocked(getAuditLogs).mockResolvedValue(page([log({ id: "b1", action: "user.sign_in" })], 60, 3));
    const { user } = renderAudit(first, 60, 3);
    expect(screen.getByText("Showing logs 1 - 25 of 60")).toBeInTheDocument();
    expect(screen.getByText("Page 1 of 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();

    await user.type(screen.getByLabelText("Actor"), "ana");
    const next = () => screen.getByRole("button", { name: "Next page" });
    const prev = () => screen.getByRole("button", { name: "Previous page" });
    await user.click(next());
    await waitFor(() => expect(screen.getByText("Page 2 of 3")).toBeInTheDocument());
    expect(getAuditLogs).toHaveBeenLastCalledWith(expect.objectContaining({ actorQuery: "ana", page: 2, limit: 25 }));
    expect(screen.getByText("Showing logs 26 - 50 of 60")).toBeInTheDocument();

    // Wait for the transition to settle (buttons re-enabled) before paging on.
    await waitFor(() => expect(next()).toBeEnabled());
    await user.click(next());
    await waitFor(() => expect(screen.getByText("Page 3 of 3")).toBeInTheDocument());
    expect(screen.getByText("Showing logs 51 - 60 of 60")).toBeInTheDocument();
    await waitFor(() => expect(prev()).toBeEnabled());
    expect(next()).toBeDisabled();

    await user.click(prev());
    await waitFor(() => expect(screen.getByText("Page 2 of 3")).toBeInTheDocument());
  });
});
