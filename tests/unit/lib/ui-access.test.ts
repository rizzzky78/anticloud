import { describe, expect, it } from "vitest";
import { canManage, isAdminOrAbove, isSuperAdmin } from "@/lib/ui-access";

const ROLES = ["SUPERADMIN", "ADMIN", "EDITOR", "VIEWER", "GUEST"] as const;

describe("lib/ui-access", () => {
  it.each(ROLES.map((r) => [r, r === "SUPERADMIN" || r === "ADMIN"] as const))(
    "isAdminOrAbove(%s) → %s",
    (role, expected) => {
      expect(isAdminOrAbove(role)).toBe(expected);
    },
  );

  it.each(ROLES.map((r) => [r, r === "SUPERADMIN"] as const))("isSuperAdmin(%s) → %s", (role, expected) => {
    expect(isSuperAdmin(role)).toBe(expected);
  });

  it.each([["superadmin"], ["admin"], [""], ["root"]])("treats unknown/lowercase role %j as non-admin", (role) => {
    expect(isAdminOrAbove(role)).toBe(false);
    expect(isSuperAdmin(role)).toBe(false);
  });

  describe("canManage", () => {
    const owned = { ownerId: "u1", isReadOnly: false };
    const ownedReadOnly = { ownerId: "u1", isReadOnly: true };
    const orphan = { ownerId: null, isReadOnly: false };

    it.each([
      ["SUPERADMIN on someone else's read-only file", ownedReadOnly, "u2", "SUPERADMIN", true],
      ["ADMIN on someone else's read-only file", ownedReadOnly, "u2", "ADMIN", true],
      ["ADMIN on an orphan file", orphan, "u2", "ADMIN", true],
      ["owner VIEWER on own writable file", owned, "u1", "VIEWER", true],
      ["owner EDITOR on own writable file", owned, "u1", "EDITOR", true],
      ["owner GUEST on own writable file", owned, "u1", "GUEST", true],
      ["owner VIEWER on own read-only file", ownedReadOnly, "u1", "VIEWER", false],
      ["stranger EDITOR", owned, "u2", "EDITOR", false],
      ["stranger VIEWER on an orphan file", orphan, "u2", "VIEWER", false],
      ["empty user id on an orphan file", orphan, "", "VIEWER", false],
    ] as const)("%s → %s", (_label, file, userId, role, expected) => {
      expect(canManage(file, userId, role)).toBe(expected);
    });
  });
});
