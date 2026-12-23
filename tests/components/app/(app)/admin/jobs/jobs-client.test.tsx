import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { retryDeadJob } from "@/actions/jobs";
import { JobsClient } from "@/app/(app)/admin/jobs/jobs-client";
import { deferred, fail, ok, setup } from "../../../../../helpers/components-render";
import { routerMock } from "../../../../../helpers/next-runtime";

vi.mock("sonner", () => import("../../../../../helpers/components-sonner"));
vi.mock("@/actions/jobs", () => ({ retryDeadJob: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

type Pages = React.ComponentProps<typeof JobsClient>["pages"];
type Job = Pages["all"]["jobs"][number];
function job(over: Partial<Job> & { id: string }): Job {
  return {
    type: "BULK_ARCHIVE",
    status: "COMPLETED",
    payload: { fileIds: ["f1", "f2"] },
    attempts: 1,
    maxAttempts: 3,
    result: null,
    error: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  };
}

const jobs = [
  job({ id: "job-pending-000001", status: "PENDING", attempts: 0 }),
  job({ id: "job-running-000002", status: "RUNNING", type: "COMPRESSION" }),
  job({ id: "job-done-000000003", status: "COMPLETED", result: { downloadUrl: "/api/jobs/x" } }),
  job({ id: "job-failed-0000004", status: "FAILED", error: "S3 timeout", attempts: 2 }),
  job({ id: "job-dead-000000005", status: "DEAD_LETTER", type: "TTL_EXPIRY", error: "Exceeded retries", attempts: 3 }),
];

/** What the server sends: the first page of every tab. */
function pagesOf(list: Job[], over: Partial<Pages> = {}): Pages {
  const only = (status: Job["status"]) => ({ jobs: list.filter((j) => j.status === status), nextCursor: null });
  return {
    all: { jobs: list, nextCursor: null },
    pending: only("PENDING"),
    running: only("RUNNING"),
    completed: only("COMPLETED"),
    failed: only("FAILED"),
    dlq: only("DEAD_LETTER"),
    ...over,
  };
}
function renderJobs(list = jobs, over?: Partial<Pages>) {
  return setup(<JobsClient pages={pagesOf(list, over)} queueDepth={7} cacheHitRate={93.456} />);
}
const bodyRows = () => screen.getAllByRole("row").slice(1);
const rowFor = (idPrefix: string) => screen.getByText(`${idPrefix.slice(0, 12)}…`).closest("tr")!;

describe("<JobsClient>", () => {
  it("shows telemetry and derived counts", () => {
    renderJobs();
    expect(screen.getByText(/Queue Depth:/)).toHaveTextContent("Queue Depth: 7 jobs");
    expect(screen.getByText(/Cache Hit Rate:/)).toHaveTextContent("Cache Hit Rate: 93.5%");
    expect(screen.getByText("1 Running")).toBeInTheDocument();
    expect(screen.getByText("1 Failures")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Failed\s*1$/ })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^DLQ\s*1$/ })).toBeInTheDocument();
  });

  it("lists every job with status, attempts and error", () => {
    renderJobs();
    expect(bodyRows()).toHaveLength(5);
    const failed = rowFor("job-failed-0000004");
    expect(failed).toHaveTextContent("Failed");
    expect(failed).toHaveTextContent("2 / 3");
    expect(failed).toHaveTextContent("S3 timeout");
    expect(rowFor("job-dead-000000005")).toHaveTextContent("DLQ (Dead)");
    expect(rowFor("job-done-000000003")).toHaveTextContent("—");
  });

  it("offers Retry only for failed and dead-lettered jobs", () => {
    renderJobs();
    expect(within(rowFor("job-failed-0000004")).getByRole("button", { name: "Retry job" })).toBeInTheDocument();
    expect(within(rowFor("job-dead-000000005")).getByRole("button", { name: "Retry job" })).toBeInTheDocument();
    for (const id of ["job-pending-000001", "job-running-000002", "job-done-000000003"]) {
      expect(within(rowFor(id)).queryByRole("button", { name: "Retry job" })).not.toBeInTheDocument();
    }
  });

  it.each([
    ["Pending", "job-pending-000001"],
    ["Running", "job-running-000002"],
    ["Completed", "job-done-000000003"],
    ["Failed", "job-failed-0000004"],
    ["DLQ", "job-dead-000000005"],
  ])("filters by the %s tab", async (tab, id) => {
    const { user } = renderJobs();
    await user.click(screen.getByRole("tab", { name: new RegExp(`^${tab}`) }));
    expect(bodyRows()).toHaveLength(1);
    expect(rowFor(id)).toBeInTheDocument();
  });

  it("searches by id, type or error text", async () => {
    const { user } = renderJobs();
    const search = screen.getByRole("textbox", { name: "Search jobs" });
    await user.type(search, "compression");
    expect(bodyRows()).toHaveLength(1);
    await user.clear(search);
    await user.type(search, "S3 TIME");
    expect(rowFor("job-failed-0000004")).toBeInTheDocument();
    expect(bodyRows()).toHaveLength(1);
    await user.clear(search);
    await user.type(search, "job-dead");
    expect(bodyRows()).toHaveLength(1);
    await user.clear(search);
    await user.type(search, "nothing-like-this");
    expect(screen.getByText("No background jobs found")).toBeInTheDocument();
  });

  it("combines tab and search", async () => {
    const { user } = renderJobs();
    await user.click(screen.getByRole("tab", { name: "Pending" }));
    await user.type(screen.getByRole("textbox", { name: "Search jobs" }), "S3");
    expect(screen.getByText("No jobs match the current filter.")).toBeInTheDocument();
  });

  it("re-queues a dead job, resetting status, attempts and error", async () => {
    vi.mocked(retryDeadJob).mockResolvedValue(ok({ jobId: "job-dead-000000005" }));
    const { user } = renderJobs();
    await user.click(within(rowFor("job-dead-000000005")).getByRole("button", { name: "Retry job" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Job re-queued"));
    expect(retryDeadJob).toHaveBeenCalledWith({ jobId: "job-dead-000000005" });
    expect(routerMock.refresh).toHaveBeenCalled();
    const row = rowFor("job-dead-000000005");
    expect(row).toHaveTextContent("Pending");
    expect(row).toHaveTextContent("0 / 3");
    expect(within(row).queryByRole("button", { name: "Retry job" })).not.toBeInTheDocument();
    expect(screen.getByText("0 Failures")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "DLQ" })).toBeInTheDocument();
  });

  it("disables only the job being retried", async () => {
    const pending = deferred<Awaited<ReturnType<typeof retryDeadJob>>>();
    vi.mocked(retryDeadJob).mockReturnValue(pending.promise);
    const { user } = renderJobs();
    await user.click(within(rowFor("job-failed-0000004")).getByRole("button", { name: "Retry job" }));
    expect(within(rowFor("job-failed-0000004")).getByRole("button", { name: "Retry job" })).toBeDisabled();
    expect(within(rowFor("job-dead-000000005")).getByRole("button", { name: "Retry job" })).toBeEnabled();
    pending.resolve(ok({ jobId: "job-failed-0000004" }));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
  });

  it("toasts a refused retry and leaves the job unchanged", async () => {
    vi.mocked(retryDeadJob).mockResolvedValue(fail("FORBIDDEN", "Only superadmins can retry jobs"));
    const { user } = renderJobs();
    await user.click(within(rowFor("job-failed-0000004")).getByRole("button", { name: "Retry job" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Only superadmins can retry jobs"));
    expect(rowFor("job-failed-0000004")).toHaveTextContent("Failed");
    expect(within(rowFor("job-failed-0000004")).getByRole("button", { name: "Retry job" })).toBeEnabled();
  });

  describe("paging", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("loads older jobs of the open tab only and marks capped counts", async () => {
      const older = job({ id: "job-older-0000006", status: "FAILED", error: "Old failure" });
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ jobs: [older], nextCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { user } = renderJobs(jobs, { failed: { jobs: [jobs[3]], nextCursor: "c1" } });
      await user.click(screen.getByRole("tab", { name: /^Failed\s*1\+$/ }));
      await user.click(screen.getByRole("button", { name: "Load more jobs" }));
      await waitFor(() => expect(bodyRows()).toHaveLength(2));
      expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/admin/jobs?limit=50&status=FAILED&cursor=c1");
      expect(screen.queryByRole("button", { name: "Load more jobs" })).not.toBeInTheDocument();
    });
  });

  it("inspects a job with timings, error, payload and result", async () => {
    const started = "2026-12-01T10:00:00.000Z";
    const done = "2026-12-01T10:00:05.000Z";
    const { user } = renderJobs([
      job({ id: "job-x", status: "COMPLETED", startedAt: started, completedAt: done, result: { downloadUrl: "/api/jobs/job-x" }, error: "warning: slow" }),
    ]);
    await user.click(screen.getByRole("button", { name: "Inspect job" }));
    const sheet = await screen.findByRole("dialog", { name: "Inspect Job Details" });
    expect(sheet).toHaveTextContent("ID: job-x");
    expect(sheet).toHaveTextContent("1 of 3 maximum");
    expect(sheet).toHaveTextContent(new Date(started).toLocaleString());
    expect(sheet).toHaveTextContent(new Date(done).toLocaleString());
    expect(sheet).toHaveTextContent("warning: slow");
    expect(within(sheet).getByText(/"fileIds": \[/)).toBeInTheDocument();
    expect(within(sheet).getByText(/"downloadUrl": "\/api\/jobs\/job-x"/)).toBeInTheDocument();
  });

  it("omits timings, error and result that are not there", async () => {
    const { user } = renderJobs([job({ id: "job-y", status: "PENDING" })]);
    await user.click(screen.getByRole("button", { name: "Inspect job" }));
    const sheet = await screen.findByRole("dialog", { name: "Inspect Job Details" });
    expect(within(sheet).getAllByText("—")).toHaveLength(2);
    expect(sheet).not.toHaveTextContent("Error Log");
    expect(sheet).not.toHaveTextContent("Result JSON");
  });
});
