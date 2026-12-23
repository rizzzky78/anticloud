/** Worker side of `worker-pool.ts`: one request in, progress messages, one reply out. */
import { ImageToolError } from "@/lib/image-tools/formats";

export type WorkerReply<Result, Progress> =
  | { type: "progress"; progress: Progress }
  | { type: "result"; result: Result }
  /** `expected`: the message is for the user and the worker is still healthy. */
  | { type: "error"; message: string; expected: boolean };

export function serveJobs<Request, Result, Progress = never>(
  handle: (request: Request, progress: (value: Progress) => void) => Promise<Result>,
) {
  const post = (reply: WorkerReply<Result, Progress>) =>
    (self as unknown as { postMessage(message: unknown): void }).postMessage(reply);
  self.addEventListener("message", async (event: MessageEvent<Request>) => {
    try {
      post({ type: "result", result: await handle(event.data, (progress) => post({ type: "progress", progress })) });
    } catch (error) {
      const expected = error instanceof ImageToolError;
      /** Codec and runtime failures can be bare numbers or strings. */
      post({ type: "error", expected, message: error instanceof Error ? error.message : String(error) });
    }
  });
}
