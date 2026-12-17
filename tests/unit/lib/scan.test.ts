import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScanStatus } from "@prisma/client";

/**
 * `scanBlock` reads `clamavEnabled` and `env.CLAMAV_STRICT` from `lib/env`,
 * which is parsed once at load. Each case mocks `lib/env` for one
 * enabled × strict combination and re-imports `lib/scan`. `lib/jobs` is mocked
 * so the import never reaches Redis or Postgres.
 */
type ScanModule = typeof import("@/lib/scan");

const UPLOADER = "user-uploader";
const OTHER = "user-other";

afterEach(() => {
  vi.doUnmock("@/lib/env");
  vi.doUnmock("@/lib/jobs");
  vi.resetModules();
});

async function loadScan(enabled: boolean, strict: boolean): Promise<ScanModule> {
  vi.resetModules();
  vi.doMock("@/lib/env", () => ({
    clamavEnabled: enabled,
    env: { CLAMAV_HOST: enabled ? "clamav" : undefined, CLAMAV_STRICT: strict },
  }));
  vi.doMock("@/lib/jobs", () => ({ enqueueJob: vi.fn() }));
  return import("@/lib/scan");
}

const STATUSES: (ScanStatus | null)[] = [null, "PENDING", "CLEAN", "INFECTED", "SKIPPED", "FAILED"];
const VIEWERS = [
  { label: "anonymous", id: null },
  { label: "uploader", id: UPLOADER },
  { label: "other user", id: OTHER },
] as const;

/** The decision table from plan/phase-25 §25.5, written out independently of the implementation. */
function expected(status: ScanStatus | null, enabled: boolean, strict: boolean, viewerId: string | null) {
  if (status === "INFECTED") return "INFECTED";
  const awaiting = status === "PENDING" || status === "FAILED";
  if (awaiting && enabled && strict && viewerId !== UPLOADER) return "SCAN_PENDING";
  return null;
}

const CASES = STATUSES.flatMap((status) =>
  [true, false].flatMap((enabled) =>
    [true, false].flatMap((strict) =>
      VIEWERS.map((viewer) => ({
        status,
        enabled,
        strict,
        viewer: viewer.label,
        viewerId: viewer.id,
        want: expected(status, enabled, strict, viewer.id),
      })),
    ),
  ),
);

describe("lib/scan scanBlock", () => {
  it.each(CASES)(
    "status=$status enabled=$enabled strict=$strict viewer=$viewer → $want",
    async ({ status, enabled, strict, viewerId, want }) => {
      const { scanBlock } = await loadScan(enabled, strict);
      expect(scanBlock({ scanStatus: status, uploaderId: UPLOADER }, viewerId)).toBe(want);
    },
  );

  it("treats an omitted viewer like an anonymous one", async () => {
    const { scanBlock } = await loadScan(true, true);
    expect(scanBlock({ scanStatus: "PENDING", uploaderId: UPLOADER })).toBe("SCAN_PENDING");
  });

  it("never matches a missing uploader with an anonymous viewer", async () => {
    const { scanBlock } = await loadScan(true, true);
    expect(scanBlock({ scanStatus: "PENDING", uploaderId: null }, null)).toBe("SCAN_PENDING");
    expect(scanBlock({ scanStatus: "FAILED", uploaderId: null }, OTHER)).toBe("SCAN_PENDING");
  });

  it("blocks INFECTED for the uploader too", async () => {
    const { scanBlock } = await loadScan(true, true);
    expect(scanBlock({ scanStatus: "INFECTED", uploaderId: UPLOADER }, UPLOADER)).toBe("INFECTED");
  });
});

describe("lib/scan assertServable", () => {
  it("throws INFECTED (423) for flagged content", async () => {
    const { assertServable } = await loadScan(true, true);
    expect(() => assertServable({ scanStatus: "INFECTED", uploaderId: UPLOADER }, UPLOADER)).toThrow(
      expect.objectContaining({ code: "INFECTED", status: 423 }),
    );
  });

  it("throws SCAN_PENDING (423) for unscanned content in strict mode", async () => {
    const { assertServable } = await loadScan(true, true);
    expect(() => assertServable({ scanStatus: "PENDING", uploaderId: UPLOADER }, OTHER)).toThrow(
      expect.objectContaining({ code: "SCAN_PENDING", status: 423 }),
    );
  });

  it("returns quietly for servable content", async () => {
    const { assertServable } = await loadScan(true, true);
    expect(() => assertServable({ scanStatus: "CLEAN", uploaderId: UPLOADER }, OTHER)).not.toThrow();
    expect(() => assertServable({ scanStatus: "PENDING", uploaderId: UPLOADER }, UPLOADER)).not.toThrow();
  });
});
