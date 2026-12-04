import { afterEach, describe, expect, it, vi } from "vitest";

const MIB = BigInt(1024 * 1024);

/** Import lib/quota with DEFAULT_STORAGE_QUOTA_MB set to `mb`. */
async function loadQuota(mb: string) {
  vi.stubEnv("DEFAULT_STORAGE_QUOTA_MB", mb);
  vi.resetModules();
  return import("@/lib/quota");
}

describe("lib/quota effectiveQuota", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  describe("with no default quota (0 = unlimited)", () => {
    it.each([
      ["SUPERADMIN with an explicit quota is never limited", "SUPERADMIN", BigInt(100), null],
      ["SUPERADMIN without a quota", "SUPERADMIN", null, null],
      ["explicit quota wins", "VIEWER", BigInt(500) * MIB, BigInt(500) * MIB],
      ["explicit 0 means unlimited", "ADMIN", BigInt(0), null],
      ["no quota falls back to unlimited default", "EDITOR", null, null],
      ["one byte quota", "GUEST", BigInt(1), BigInt(1)],
    ])("%s", async (_label, role, storageQuota, expected) => {
      const { effectiveQuota } = await loadQuota("0");
      expect(effectiveQuota({ role, storageQuota })).toBe(expected);
    });
  });

  describe("with DEFAULT_STORAGE_QUOTA_MB=1024", () => {
    it.each([
      ["user without a quota gets the default in bytes", "VIEWER", null, BigInt(1024) * MIB],
      ["ADMIN without a quota gets the default too", "ADMIN", null, BigInt(1024) * MIB],
      ["explicit quota still wins over the default", "VIEWER", BigInt(10) * MIB, BigInt(10) * MIB],
      ["explicit 0 overrides the default to unlimited", "VIEWER", BigInt(0), null],
      ["SUPERADMIN ignores the default", "SUPERADMIN", null, null],
    ])("%s", async (_label, role, storageQuota, expected) => {
      const { effectiveQuota } = await loadQuota("1024");
      expect(effectiveQuota({ role, storageQuota })).toBe(expected);
    });
  });
});
