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
    expect(screen.queryByRole("button", { name: "Load more logs" })).not.toBeInTheDocument();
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
        startDate: new Date(2026, 10, 1).toISOString(),
        endDate: new Date(2026, 10, 30, 23, 59, 59, 999).toISOString(),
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
    expect(document.querySelectorAll(".animate-pulse > div")).toHaveLength(5);
    pending.resolve(page([log({ id: "l1" })], 1, 1));
    await waitFor(() => expect(document.querySelectorAll(".animate-pulse > div")).toHaveLength(0));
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

  it("appends further pages of the applied filters until the last one", async () => {
    const first = Array.from({ length: 25 }, (_, i) => log({ id: `a${i}` }));
    const { user } = renderAudit(first, 27, 2);
    expect(screen.getByText("Showing 25 of 27 logs")).toBeInTheDocument();

    // Typed but not applied: must not leak into the next page.
    await user.type(screen.getByLabelText("Actor"), "ana");
    // Offset pages shift when new entries arrive, so a row can come back.
    vi.mocked(getAuditLogs).mockResolvedValue(page([log({ id: "a24" }), log({ id: "b1" }), log({ id: "b2" })], 27, 2));
    await user.click(screen.getByRole("button", { name: "Load more logs" }));
    expect(await screen.findByText("Showing 27 of 27 logs")).toBeInTheDocument();
    expect(getAuditLogs).toHaveBeenCalledWith({ page: 2, limit: 25 });
    expect(screen.getAllByRole("row")).toHaveLength(28);
    expect(screen.queryByRole("button", { name: "Load more logs" })).not.toBeInTheDocument();
  });

  it("offers a retry when a further page fails, keeping the rows", async () => {
    vi.mocked(getAuditLogs).mockResolvedValue(fail("INTERNAL", "Database unavailable"));
    const { user } = renderAudit([log({ id: "l1" })], 30, 2);
    await user.click(screen.getByRole("button", { name: "Load more logs" }));
    expect(await screen.findByText("Database unavailable")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByText("Ana Lima")).toBeInTheDocument();
  });

  it("drops a further page that arrives after a new search", async () => {
    const stale = deferred<Awaited<ReturnType<typeof getAuditLogs>>>();
    vi.mocked(getAuditLogs).mockReturnValueOnce(stale.promise);
    const { user } = renderAudit([log({ id: "l1" })], 30, 2);
    await user.click(screen.getByRole("button", { name: "Load more logs" }));
    vi.mocked(getAuditLogs).mockResolvedValue(page([log({ id: "n1" })], 1, 1));
    await user.click(screen.getByRole("button", { name: "Apply filters" }));
    expect(await screen.findByText("Showing 1 of 1 logs")).toBeInTheDocument();
    stale.resolve(page([log({ id: "old" })], 30, 2));
    await stale.promise;
    expect(screen.getByText("Showing 1 of 1 logs")).toBeInTheDocument();
  });
});
