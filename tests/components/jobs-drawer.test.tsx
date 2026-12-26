import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { getJob } from "@/actions/jobs";
import { useSession } from "@/lib/auth-client";
import { type JobItem, useJobs } from "@/components/jobs-context";
import { JobsDrawer } from "@/components/jobs-drawer";
import { fail, ok } from "../helpers/components-render";
import { setupWithJobs } from "../helpers/components-providers";

vi.mock("sonner", () => import("../helpers/components-sonner"));
vi.mock("@/lib/auth-client", () => ({ useSession: vi.fn() }));
vi.mock("@/actions/jobs", () => ({ getJob: vi.fn() }));

// vaul (Drawer) captures the pointer on press; jsdom lacks the API.
Element.prototype.setPointerCapture ??= () => {};

const USER = "user-1";
const KEY = `anticloud:recent-jobs:${USER}`;

function job(over: Partial<JobItem> & { id: string }): JobItem {
  return {
    type: "BULK_ARCHIVE",
    status: "PENDING",
    attempts: 0,
    maxAttempts: 3,
    error: null,
    result: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...over,
  };
}

/** Serve getJob from a mutable table, like the server would. */
let table: Record<string, JobItem>;
function serveTable() {
  vi.mocked(getJob).mockImplementation(async (input: unknown) => {
    const { jobId } = input as { jobId: string };
    const found = table[jobId];
    return (found ? ok(found) : fail("NOT_FOUND", "Job not found")) as never;
  });
}

/** Test consumer: exposes the context through plain controls. */
function Console() {
  const { jobs, addJob, setDrawerOpen, isDrawerOpen } = useJobs();
  return (
    <>
      <button onClick={() => addJob("job-new")}>Track job-new</button>
      <button onClick={() => setDrawerOpen(true)}>Open tasks</button>
      <output aria-label="tracked">{jobs.map((j) => `${j.id}:${j.status}`).join(",")}</output>
      <output aria-label="drawer">{String(isDrawerOpen)}</output>
      <JobsDrawer />
    </>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  table = {};
  serveTable();
  vi.mocked(useSession).mockReturnValue({ data: { user: { id: USER } } } as never);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.useRealTimers());

describe("useJobs", () => {
  it("throws outside a JobsProvider", () => {
    expect(() => renderHook(() => useJobs())).toThrow("useJobs must be used within a JobsProvider");
  });
});

describe("<JobsProvider> + <JobsDrawer>", () => {
  it("shows the empty state and no Clear button when nothing is tracked", async () => {
    const { user } = setupWithJobs(<Console />);
    await user.click(screen.getByRole("button", { name: "Open tasks" }));
    const drawer = await screen.findByRole("dialog", { name: "Task Console" });
    expect(drawer).toHaveTextContent("No tasks found");
    expect(within(drawer).queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
    expect(getJob).not.toHaveBeenCalled();
  });

  it("does not read storage without a signed-in user", () => {
    vi.mocked(useSession).mockReturnValue({ data: null } as never);
    localStorage.setItem(KEY, JSON.stringify(["job-a"]));
    setupWithJobs(<Console />);
    expect(getJob).not.toHaveBeenCalled();
  });

  it("restores tracked job ids for the signed-in user and renders each job newest first", async () => {
    table = {
      "job-old-0001": job({ id: "job-old-0001", type: "COMPRESSION", status: "FAILED", error: "ffmpeg exited with 1", createdAt: "2026-12-01T00:00:00.000Z" }),
      "job-new-0002": job({ id: "job-new-0002", status: "COMPLETED", result: { downloadUrl: "/api/jobs/job-new-0002/download" }, createdAt: "2026-12-03T00:00:00.000Z" }),
    };
    localStorage.setItem(KEY, JSON.stringify(["job-old-0001", "job-new-0002"]));
    localStorage.setItem("anticloud:recent-jobs:someone-else", JSON.stringify(["job-x"]));
    const { user } = setupWithJobs(<Console />);

    await waitFor(() => expect(screen.getByLabelText("tracked")).toHaveTextContent("job-new-0002:COMPLETED,job-old-0001:FAILED"));
    expect(getJob).toHaveBeenCalledTimes(2);
    expect(getJob).not.toHaveBeenCalledWith({ jobId: "job-x" });

    await user.click(screen.getByRole("button", { name: "Open tasks" }));
    const drawer = await screen.findByRole("dialog", { name: "Task Console" });
    const headings = within(drawer).getAllByRole("heading", { level: 4 }).map((h) => h.textContent);
    expect(headings).toEqual(["Bulk Download Archive", "File Compression"]);
    expect(drawer).toHaveTextContent("ID: job-new-…");
    expect(within(drawer).getByRole("link", { name: "Download ZIP" })).toHaveAttribute("href", "/api/jobs/job-new-0002/download");
    expect(drawer).toHaveTextContent("Completed");
    expect(drawer).toHaveTextContent("Failed");
    expect(within(drawer).getByTitle("ffmpeg exited with 1")).toBeInTheDocument();
    // Status transitions are only toasted after the first observation.
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("drops ids the server no longer returns and rewrites storage", async () => {
    table = { "job-a": job({ id: "job-a", status: "COMPLETED" }) };
    localStorage.setItem(KEY, JSON.stringify(["job-a", "job-gone"]));
    setupWithJobs(<Console />);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(["job-a"]));
    expect(screen.getByLabelText("tracked")).toHaveTextContent("job-a:COMPLETED");
  });

  it("renders pending/running progress, DLQ badge, compression link and raw unknown types", async () => {
    const jobs = [
      job({ id: "p-000000001", status: "PENDING", createdAt: "2026-12-03T05:00:00.000Z" }),
      job({ id: "r-000000001", status: "RUNNING", type: "TTL_EXPIRY", createdAt: "2026-12-03T04:00:00.000Z" }),
      job({ id: "d-000000001", status: "DEAD_LETTER", type: "CUSTOM_TASK", error: "gave up", createdAt: "2026-12-03T03:00:00.000Z" }),
      job({ id: "c-000000001", status: "COMPLETED", type: "COMPRESSION", result: { derivedFileId: "file-9" }, createdAt: "2026-12-03T02:00:00.000Z" }),
    ];
    table = Object.fromEntries(jobs.map((j) => [j.id, j]));
    localStorage.setItem(KEY, JSON.stringify(Object.keys(table)));
    const { user } = setupWithJobs(<Console />);
    await waitFor(() => expect(screen.getByLabelText("tracked").textContent?.split(",")).toHaveLength(4));
    await user.click(screen.getByRole("button", { name: "Open tasks" }));
    const drawer = await screen.findByRole("dialog", { name: "Task Console" });

    expect(within(drawer).getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual([
      "Bulk Download Archive",
      "TTL Expiry Cleanup",
      "CUSTOM_TASK",
      "File Compression",
    ]);
    expect(within(drawer).getAllByRole("status").map((s) => s.textContent)).toEqual(["Waiting in queue…", "Processing…"]);
    expect(drawer).toHaveTextContent("DLQ");
    expect(drawer).toHaveTextContent("gave up");

    const view = within(drawer).getByRole("link", { name: "View Compressed File" });
    expect(view).toHaveAttribute("href", "/files/file-9");
    await user.click(view);
    await waitFor(() => expect(screen.getByLabelText("drawer")).toHaveTextContent("false"));
  });

  it("hides the download button when a completed archive has no URL", async () => {
    table = { "job-a": job({ id: "job-a", status: "COMPLETED", result: {} }) };
    localStorage.setItem(KEY, JSON.stringify(["job-a"]));
    const { user } = setupWithJobs(<Console />);
    await waitFor(() => expect(screen.getByLabelText("tracked")).toHaveTextContent("job-a:COMPLETED"));
    await user.click(screen.getByRole("button", { name: "Open tasks" }));
    const drawer = await screen.findByRole("dialog", { name: "Task Console" });
    expect(within(drawer).queryByRole("link")).not.toBeInTheDocument();
  });

  it("addJob tracks a new id first, persists it and ignores duplicates", async () => {
    table = {
      "job-new": job({ id: "job-new", status: "COMPLETED" }),
      "job-a": job({ id: "job-a", status: "COMPLETED" }),
    };
    localStorage.setItem(KEY, JSON.stringify(["job-a"]));
    const { user } = setupWithJobs(<Console />);
    await waitFor(() => expect(getJob).toHaveBeenCalledTimes(1));

    await user.click(screen.getByRole("button", { name: "Track job-new" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(["job-new", "job-a"]));
    await waitFor(() => expect(screen.getByLabelText("tracked").textContent).toContain("job-new:COMPLETED"));

    const calls = vi.mocked(getJob).mock.calls.length;
    await user.click(screen.getByRole("button", { name: "Track job-new" }));
    expect(getJob).toHaveBeenCalledTimes(calls);
  });

  it("keeps at most 20 recent ids", async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `job-${i}`);
    for (const id of [...ids, "job-new"]) table[id] = job({ id, status: "COMPLETED" });
    localStorage.setItem(KEY, JSON.stringify(ids));
    const { user } = setupWithJobs(<Console />);
    await waitFor(() => expect(getJob).toHaveBeenCalledTimes(20));
    await user.click(screen.getByRole("button", { name: "Track job-new" }));
    await waitFor(() => expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual(["job-new", ...ids.slice(0, 19)]));
  });

  it("Clear forgets every job and removes the storage key", async () => {
    table = { "job-a": job({ id: "job-a", status: "COMPLETED" }) };
    localStorage.setItem(KEY, JSON.stringify(["job-a"]));
    const { user } = setupWithJobs(<Console />);
    await waitFor(() => expect(screen.getByLabelText("tracked")).toHaveTextContent("job-a:COMPLETED"));
    await user.click(screen.getByRole("button", { name: "Open tasks" }));
    const drawer = await screen.findByRole("dialog", { name: "Task Console" });
    await user.click(within(drawer).getByRole("button", { name: "Clear" }));

    expect(localStorage.getItem(KEY)).toBeNull();
    expect(screen.getByLabelText("tracked")).toBeEmptyDOMElement();
    expect(await within(drawer).findByText("No tasks found")).toBeInTheDocument();
  });

  it("the close button closes the drawer", async () => {
    const { user } = setupWithJobs(<Console />);
    await user.click(screen.getByRole("button", { name: "Open tasks" }));
    const drawer = await screen.findByRole("dialog", { name: "Task Console" });
    await user.click(within(drawer).getByRole("button", { name: "Close tasks console" }));
    await waitFor(() => expect(screen.getByLabelText("drawer")).toHaveTextContent("false"));
  });

  describe("polling", () => {
    async function mountWith(initial: JobItem) {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      table = { [initial.id]: initial };
      localStorage.setItem(KEY, JSON.stringify([initial.id]));
      const { JobsProvider } = await import("@/components/jobs-context");
      render(
        <JobsProvider>
          <Console />
        </JobsProvider>,
      );
      await waitFor(() => expect(screen.getByLabelText("tracked")).toHaveTextContent(`${initial.id}:${initial.status}`));
    }

    async function tick() {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000);
      });
    }

    it("re-fetches active jobs every 3 s and toasts when an archive completes", async () => {
      await mountWith(job({ id: "job-a", status: "RUNNING" }));
      expect(getJob).toHaveBeenCalledTimes(1);
      await tick();
      expect(getJob).toHaveBeenCalledTimes(2);

      table["job-a"] = job({ id: "job-a", status: "COMPLETED", result: { downloadUrl: "/api/jobs/job-a/download" } });
      await tick();
      await waitFor(() => expect(screen.getByLabelText("tracked")).toHaveTextContent("job-a:COMPLETED"));
      expect(toast.success).toHaveBeenCalledWith(
        "Bulk download archive is ready!",
        expect.objectContaining({
          description: "Click below to download your files.",
          action: expect.objectContaining({ label: "Download ZIP" }),
          duration: 10000,
        }),
      );

      // Once nothing is active, polling stops.
      const calls = vi.mocked(getJob).mock.calls.length;
      await tick();
      await tick();
      expect(getJob).toHaveBeenCalledTimes(calls);
    });

    it("toasts a completed compression with a View File action", async () => {
      await mountWith(job({ id: "job-c", type: "COMPRESSION", status: "PENDING" }));
      table["job-c"] = job({ id: "job-c", type: "COMPRESSION", status: "COMPLETED", result: { derivedFileId: "file-9" } });
      await tick();
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Compression complete!",
          expect.objectContaining({ action: expect.objectContaining({ label: "View File" }), duration: 6000 }),
        ),
      );
    });

    it("toasts failures with the job error, or a fallback description", async () => {
      await mountWith(job({ id: "job-c", type: "COMPRESSION", status: "RUNNING" }));
      table["job-c"] = job({ id: "job-c", type: "COMPRESSION", status: "FAILED", error: "Unsupported codec" });
      await tick();
      expect(toast.error).not.toHaveBeenCalled();
      table["job-c"] = job({ id: "job-c", type: "COMPRESSION", status: "DEAD_LETTER", error: "Unsupported codec" });
      await tick();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Compression job failed", { description: "Unsupported codec" }),
      );
    });

    it("labels non-compression failures as Archive and falls back when no error text", async () => {
      await mountWith(job({ id: "job-a", status: "RUNNING" }));
      table["job-a"] = job({ id: "job-a", status: "DEAD_LETTER", error: null });
      await tick();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Archive job failed", {
          description: "An error occurred during execution.",
        }),
      );
    });

    it("does not poll when every job is already finished", async () => {
      await mountWith(job({ id: "job-a", status: "COMPLETED" }));
      await tick();
      await tick();
      expect(getJob).toHaveBeenCalledTimes(1);
    });
  });
});
