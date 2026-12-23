import { ImageToolError } from "@/lib/image-tools/formats";
import type { WorkerReply } from "@/lib/image-tools/worker-host";

interface PoolOptions {
  size: number;
  /** Keep workers (and what they loaded) between jobs, or free their memory once idle. */
  keepAlive?: boolean;
  /** Give up on a job after this long without a message from its worker. */
  idleTimeoutMs?: number;
}

interface Job<Request, Result, Progress> {
  /** Called when the job's turn comes, so a long queue holds no decoded images. */
  prepare: () => Promise<{ request: Request; transfer?: Transferable[] }>;
  signal: AbortSignal;
  onStart: () => void;
  onProgress?: (progress: Progress) => void;
  resolve: (result: Result) => void;
  reject: (error: unknown) => void;
}

/**
 * Runs jobs on a few Web Workers, in order. A worker is replaced after a
 * cancelled job (the only way to stop WASM midway) and after an unexpected
 * failure, because a codec that aborted cannot be used again.
 */
export function createWorkerPool<Request, Result, Progress = never>(
  spawn: () => Worker,
  { size, keepAlive = false, idleTimeoutMs }: PoolOptions,
) {
  type AnyJob = Job<Request, Result, Progress>;
  const waiting: AnyJob[] = [];
  const idle: Worker[] = [];
  const running = new Set<() => void>();

  const next = () => {
    while (running.size < size) {
      const job = waiting.shift();
      if (!job) break;
      start(job);
    }
    if (running.size === 0 && waiting.length === 0 && !keepAlive) {
      for (const worker of idle.splice(0)) worker.terminate();
    }
  };

  const start = (job: AnyJob) => {
    const worker = idle.pop() ?? spawn();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;

    const finish = (healthy: boolean, settle: () => void) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      job.signal.removeEventListener("abort", onAbort);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      running.delete(stop);
      if (healthy) idle.push(worker);
      else worker.terminate();
      settle();
      next();
    };
    const fail = (error: unknown) => finish(false, () => job.reject(error));
    const onAbort = () => fail(job.signal.reason);
    const stop = () => fail(new DOMException("Stopped", "AbortError"));
    const watch = () => {
      if (!idleTimeoutMs) return;
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error("The image took too long to process.")), idleTimeoutMs);
    };

    worker.onmessage = ({ data }: MessageEvent<WorkerReply<Result, Progress>>) => {
      watch();
      if (data.type === "progress") job.onProgress?.(data.progress);
      else if (data.type === "result") finish(true, () => job.resolve(data.result));
      else if (data.expected) finish(true, () => job.reject(new ImageToolError(data.message)));
      else fail(new Error(data.message));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      fail(new Error(event.message || "The image worker stopped."));
    };
    worker.onmessageerror = () => fail(new Error("The image worker sent an unreadable reply."));

    running.add(stop);
    job.signal.addEventListener("abort", onAbort);
    job.onStart();
    job.prepare().then(
      ({ request, transfer }) => {
        if (finished) return;
        watch();
        worker.postMessage(request, transfer ?? []);
      },
      (error) => finish(true, () => job.reject(error)),
    );
  };

  return {
    run(options: Omit<AnyJob, "resolve" | "reject">): Promise<Result> {
      return new Promise((resolve, reject) => {
        const job: AnyJob = { ...options, resolve, reject };
        const leaveQueue = () => {
          const at = waiting.indexOf(job);
          if (at < 0) return;
          waiting.splice(at, 1);
          reject(job.signal.reason);
        };
        job.signal.addEventListener("abort", leaveQueue, { once: true });
        waiting.push(job);
        next();
      });
    },
    /** Stop everything and free the workers. The pool can be used again afterwards. */
    dispose() {
      for (const job of waiting.splice(0)) job.reject(new DOMException("Stopped", "AbortError"));
      for (const stop of [...running]) stop();
      for (const worker of idle.splice(0)) worker.terminate();
    },
  };
}
