import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clamdVersion, pingClamd, scanStream } from "@/lib/clamav";

/**
 * `lib/clamav` reads its target from `lib/env`; the mock points it at a fake
 * clamd (`net.createServer`) started per test on an ephemeral port.
 */
const cfg = vi.hoisted(() => ({
  env: { CLAMAV_HOST: "127.0.0.1" as string | undefined, CLAMAV_PORT: 0, CLAMAV_TIMEOUT_MS: 5_000 },
}));
vi.mock("@/lib/env", () => cfg);

const COMMAND = Buffer.from("zINSTREAM\0");

interface Received {
  command: string;
  payload: Buffer;
  frames: number[];
  terminated: boolean;
}

const servers: { server: Server; sockets: Set<Socket> }[] = [];

afterEach(async () => {
  cfg.env.CLAMAV_HOST = "127.0.0.1";
  cfg.env.CLAMAV_TIMEOUT_MS = 5_000;
  for (const { server, sockets } of servers.splice(0)) {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

/** Start a fake clamd and point the client at it. */
async function fakeClamd(onConnection: (socket: Socket) => void): Promise<void> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    onConnection(socket);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  servers.push({ server, sockets });
  cfg.env.CLAMAV_PORT = (server.address() as AddressInfo).port;
}

/**
 * Decode INSTREAM framing as it arrives. Calls `onDone` once the zero-length
 * terminator is read, and `onBytes` with the running payload size.
 */
function readInstream(
  socket: Socket,
  onDone: (r: Received) => void,
  onBytes?: (total: number) => void,
): void {
  let buf = Buffer.alloc(0);
  let commandRead = false;
  const frames: number[] = [];
  const parts: Buffer[] = [];
  let total = 0;
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (!commandRead) {
      if (buf.length < COMMAND.length) return;
      commandRead = true;
      buf = buf.subarray(COMMAND.length);
    }
    while (buf.length >= 4) {
      const len = buf.readUInt32BE(0);
      if (len === 0) {
        onDone({ command: COMMAND.toString(), payload: Buffer.concat(parts), frames, terminated: true });
        return;
      }
      if (buf.length < 4 + len) break;
      frames.push(len);
      parts.push(buf.subarray(4, 4 + len));
      total += len;
      buf = buf.subarray(4 + len);
      onBytes?.(total);
    }
  });
}

/** A free TCP port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** Deterministic pseudo-random bytes, emitted in uneven chunks. */
function sample(size: number): Buffer {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = (i * 31 + (i >> 7)) & 0xff;
  return out;
}

function chunked(buf: Buffer, sizes: number[]): Readable {
  const pieces: Buffer[] = [];
  let offset = 0;
  let i = 0;
  while (offset < buf.length) {
    const n = sizes[i++ % sizes.length];
    pieces.push(buf.subarray(offset, offset + n));
    offset += n;
  }
  return Readable.from(pieces);
}

describe("lib/clamav scanStream", () => {
  it("frames the exact bytes in ≤ 64 KiB chunks with a zero terminator, OK → clean", async () => {
    const data = sample(300_000);
    let received: Received | null = null;
    await fakeClamd((socket) =>
      readInstream(socket, (r) => {
        received = r;
        socket.end("stream: OK\0");
      }),
    );

    await expect(scanStream(chunked(data, [1, 70_000, 123_457, 5]))).resolves.toEqual({ result: "clean" });

    const r = received as Received | null;
    expect(r).not.toBeNull();
    expect(r!.command).toBe("zINSTREAM\0");
    expect(r!.terminated).toBe(true);
    expect(r!.payload.equals(data)).toBe(true);
    expect(Math.max(...r!.frames)).toBeLessThanOrEqual(64 * 1024);
  });

  it("sends only the terminator for an empty stream", async () => {
    let received: Received | null = null;
    await fakeClamd((socket) =>
      readInstream(socket, (r) => {
        received = r;
        socket.end("stream: OK\0");
      }),
    );

    await expect(scanStream(Readable.from([]))).resolves.toEqual({ result: "clean" });
    expect((received as Received | null)?.payload.length).toBe(0);
  });

  it("FOUND → infected with the signature name", async () => {
    await fakeClamd((socket) => readInstream(socket, () => socket.end("stream: Win.Test.Sample_HDB-1 FOUND\0")));

    await expect(scanStream(Readable.from([sample(1024)]))).resolves.toEqual({
      result: "infected",
      signature: "Win.Test.Sample_HDB-1",
    });
  });

  it("size-limit reply followed by an early close → too_large", async () => {
    await fakeClamd((socket) => {
      let replied = false;
      readInstream(
        socket,
        () => {},
        (total) => {
          if (total >= 256 * 1024 && !replied) {
            replied = true;
            socket.write("INSTREAM size limit exceeded. ERROR\0", () => socket.destroy());
          }
        },
      );
    });

    const big = sample(8 * 1024 * 1024);
    await expect(scanStream(chunked(big, [64 * 1024]))).resolves.toEqual({ result: "too_large" });
  });

  it("throws on an unknown reply", async () => {
    await fakeClamd((socket) => readInstream(socket, () => socket.end("UNKNOWN COMMAND\0")));

    await expect(scanStream(Readable.from([sample(10)]))).rejects.toThrow(/Unexpected clamd reply/);
  });

  it("throws when clamd stays silent past the idle timeout", async () => {
    cfg.env.CLAMAV_TIMEOUT_MS = 200;
    await fakeClamd((socket) => readInstream(socket, () => {}));

    await expect(scanStream(Readable.from([sample(10)]))).rejects.toThrow(/timed out/);
  });

  it("throws when the connection is refused", async () => {
    cfg.env.CLAMAV_PORT = await closedPort();

    await expect(scanStream(Readable.from([sample(10)]))).rejects.toThrow();
  });

  it("throws when clamd closes without a reply", async () => {
    await fakeClamd((socket) => readInstream(socket, () => socket.end()));

    await expect(scanStream(Readable.from([sample(10)]))).rejects.toThrow(/without a reply/);
  });

  it("throws the source error when the input stream fails", async () => {
    await fakeClamd((socket) => readInstream(socket, () => socket.end("stream: OK\0")));
    const failing = new Readable({
      read() {
        this.destroy(new Error("storage read failed"));
      },
    });

    await expect(scanStream(failing)).rejects.toThrow(/storage read failed/);
  });

  it("throws when scanning is not configured", async () => {
    cfg.env.CLAMAV_HOST = undefined;

    await expect(scanStream(Readable.from([sample(10)]))).rejects.toThrow(/not configured/);
  });
});

describe("lib/clamav pingClamd / clamdVersion", () => {
  it("PONG → true", async () => {
    await fakeClamd((socket) =>
      socket.once("data", (d: Buffer) => {
        if (d.toString() === "zPING\0") socket.end("PONG\0");
      }),
    );

    await expect(pingClamd()).resolves.toBe(true);
  });

  it("refused connection → false, never throws", async () => {
    cfg.env.CLAMAV_PORT = await closedPort();

    await expect(pingClamd()).resolves.toBe(false);
  });

  it("returns the engine/database version string", async () => {
    const version = "ClamAV 1.4.1/27490/Tue Dec 16 09:24:01 2026";
    await fakeClamd((socket) =>
      socket.once("data", (d: Buffer) => {
        if (d.toString() === "zVERSION\0") socket.end(`${version}\0`);
      }),
    );

    await expect(clamdVersion()).resolves.toBe(version);
  });
});
