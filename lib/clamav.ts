import { createConnection, type Socket } from "node:net";
import type { Readable } from "node:stream";
import { env } from "@/lib/env";

/**
 * Minimal clamd client (plan/phase-25 §5).
 *
 * Speaks clamd's null-terminated `z` commands over TCP. Content is streamed
 * with `zINSTREAM` in length-prefixed chunks, so nothing is buffered in full
 * or written to disk. Only the worker scans; the web app may ping.
 */

/** Largest INSTREAM frame sent to clamd. */
const MAX_FRAME = 64 * 1024;
const PING_TIMEOUT_MS = 2_000;

export type ScanStreamResult =
  | { result: "clean" }
  | { result: "infected"; signature: string }
  | { result: "too_large" };

/** The peer closed while we were still writing; its reply may still be readable. */
function isPeerClosed(err: NodeJS.ErrnoException): boolean {
  return err.code === "EPIPE" || err.code === "ECONNRESET";
}

/** Strip the null terminator and surrounding whitespace from a clamd reply. */
function replyText(buf: Buffer): string {
  const nul = buf.indexOf(0);
  return (nul === -1 ? buf : buf.subarray(0, nul)).toString("utf8").trim();
}

/** Resolve once the socket can take more data, or once it is gone. */
function writable(socket: Socket): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      socket.off("drain", done);
      socket.off("close", done);
      resolve();
    };
    socket.once("drain", done);
    socket.once("close", done);
  });
}

/**
 * Open one clamd connection, let `send` write the command, and resolve with
 * the first null-terminated reply (or whatever arrived before the peer
 * closed). Rejects on connection errors, idle timeout and an empty close.
 *
 * @param idleMs socket inactivity limit in either direction, not total time.
 * @param replyMs once `send` has written everything, how long to wait for
 *   the reply instead. clamd sends nothing until its verdict and has no
 *   progress messages, so a slow scan must not count as an idle peer.
 */
function exchange(
  idleMs: number,
  send: (socket: Socket) => Promise<void>,
  onSettle?: () => void,
  replyMs?: number,
): Promise<string> {
  const host = env.CLAMAV_HOST;
  if (!host) return Promise.reject(new Error("ClamAV is not configured (CLAMAV_HOST is unset)"));

  return new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host, port: env.CLAMAV_PORT });
    const received: Buffer[] = [];
    let settled = false;
    let peerClosed = false;
    let awaitingReply = false;

    const finish = (err: Error | null, reply?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      onSettle?.();
      if (err) reject(err);
      else resolve(reply ?? "");
    };

    socket.setTimeout(idleMs);
    socket.on("timeout", () =>
      finish(
        new Error(
          awaitingReply
            ? `clamd sent no verdict within ${replyMs} ms after the stream ended`
            : `clamd timed out after ${idleMs} ms without activity`,
        ),
      ),
    );

    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      const buf = Buffer.concat(received);
      if (buf.includes(0)) finish(null, replyText(buf));
    });

    socket.on("error", (err: NodeJS.ErrnoException) => {
      /** clamd may close early (size limit); keep the reply it already sent. */
      if (isPeerClosed(err)) {
        peerClosed = true;
        return;
      }
      finish(err);
    });

    socket.on("close", () => {
      const reply = replyText(Buffer.concat(received));
      if (reply) finish(null, reply);
      else finish(new Error(peerClosed ? "clamd reset the connection without a reply" : "clamd closed the connection without a reply"));
    });

    send(socket).then(
      () => {
        if (replyMs === undefined || settled || socket.destroyed) return;
        awaitingReply = true;
        socket.setTimeout(replyMs);
      },
      (err: Error) => {
        /** A write that failed because clamd hung up is settled by `close`. */
        if (!peerClosed && !socket.destroyed) finish(err);
      },
    );
  });
}

/** Write `zINSTREAM`, the content as ≤ 64 KiB frames, then the zero-length terminator. */
async function pumpInstream(socket: Socket, stream: Readable): Promise<void> {
  socket.write("zINSTREAM\0");
  for await (const chunk of stream) {
    const buf: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    for (let offset = 0; offset < buf.length; offset += MAX_FRAME) {
      if (socket.destroyed || !socket.writable) return;
      const frame = buf.subarray(offset, offset + MAX_FRAME);
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(frame.length, 0);
      socket.write(header);
      if (!socket.write(frame)) await writable(socket);
    }
  }
  if (!socket.destroyed && socket.writable) socket.write(Buffer.alloc(4));
}

/** Map an INSTREAM reply to a verdict; anything unknown throws so the job retries. */
function parseScanReply(reply: string): ScanStreamResult {
  if (reply === "stream: OK") return { result: "clean" };
  const found = /^stream: (.+) FOUND$/.exec(reply);
  if (found) return { result: "infected", signature: found[1].trim() };
  if (/size limit exceeded/i.test(reply) && /ERROR$/.test(reply)) return { result: "too_large" };
  throw new Error(`Unexpected clamd reply: ${reply.slice(0, 200)}`);
}

/**
 * Scan a byte stream with clamd `INSTREAM`. Honors socket backpressure and
 * the idle timeout (`CLAMAV_TIMEOUT_MS`) while streaming, then waits up to
 * `CLAMAV_SCAN_TIMEOUT_MS` for the verdict. The source stream is destroyed once
 * clamd has answered. Throws on connection errors, timeouts and unknown
 * replies.
 */
export async function scanStream(stream: Readable): Promise<ScanStreamResult> {
  let sourceError: Error | null = null;
  /** Stays attached: a late error on the discarded source must not crash the worker. */
  stream.on("error", (err: Error) => {
    sourceError ??= err;
  });

  const reply = await exchange(
    env.CLAMAV_TIMEOUT_MS,
    (socket) =>
      pumpInstream(socket, stream).catch((err: Error) => {
        /** A failing source must not be reported as clamd's verdict. */
        socket.destroy(err);
        throw err;
      }),
    () => {
      if (!stream.destroyed) stream.destroy();
    },
    env.CLAMAV_SCAN_TIMEOUT_MS,
  );
  if (sourceError) throw sourceError;
  return parseScanReply(reply);
}

/** True when clamd answers `PONG` within 2 s. Never throws. */
export async function pingClamd(): Promise<boolean> {
  try {
    const reply = await exchange(PING_TIMEOUT_MS, async (socket) => {
      socket.write("zPING\0");
    });
    return reply === "PONG";
  } catch {
    return false;
  }
}

/** Engine and signature database version, e.g. `ClamAV 1.4.1/27490/Tue Dec 16 09:24:01 2026`. */
export async function clamdVersion(): Promise<string> {
  const reply = await exchange(env.CLAMAV_TIMEOUT_MS, async (socket) => {
    socket.write("zVERSION\0");
  });
  if (!reply.startsWith("ClamAV ")) throw new Error(`Unexpected clamd version reply: ${reply.slice(0, 200)}`);
  return reply;
}
