import { describe, expect, it } from "vitest";
import type { Role, Visibility } from "@prisma/client";
import { accessibleFilesSql, hasMinimumLevel, resolveAccess } from "@/lib/permissions";

const ROLES: Role[] = ["SUPERADMIN", "ADMIN", "EDITOR", "VIEWER", "GUEST"];
const RANK: Record<Role, number> = { SUPERADMIN: 5, ADMIN: 4, EDITOR: 3, VIEWER: 2, GUEST: 1 };

const file = (
  ownerId: string | null,
  visibility: Visibility = "PRIVATE",
  isMentionRestricted = false,
) => ({ ownerId, visibility, isMentionRestricted });
const user = (role: Role, id = "me") => ({ id, role });

describe("lib/permissions", () => {
  describe("hasMinimumLevel", () => {
    const matrix = ROLES.flatMap((level) => ROLES.map((min) => [level, min, RANK[level] >= RANK[min]] as const));
    it.each(matrix)("hasMinimumLevel(%s, %s) → %s", (level, min, expected) => {
      expect(hasMinimumLevel(level, min)).toBe(expected);
    });
  });

  describe("resolveAccess", () => {
    it.each(ROLES.flatMap((grant) => [[grant], [null]]))("SUPERADMIN always resolves to SUPERADMIN (grant %s)", (grant) => {
      expect(resolveAccess(user("SUPERADMIN"), file("other", "PRIVATE", true), grant as Role | null, false)).toBe(
        "SUPERADMIN",
      );
    });

    it.each(ROLES.filter((r) => r !== "SUPERADMIN"))("an owner with system role %s gets ADMIN", (role) => {
      expect(resolveAccess(user(role), file("me", "PRIVATE", true), null, false)).toBe("ADMIN");
    });

    it.each([
      // [label, caller, file, explicit grant, mentioned, expected]
      ["global ADMIN manages an orphan private file", user("ADMIN"), file(null), null, false, "ADMIN"],
      ["global EDITOR cannot read an orphan private file", user("EDITOR"), file(null), null, false, null],
      ["VIEWER reads an orphan public file", user("VIEWER"), file(null, "PUBLIC"), null, false, "VIEWER"],
      ["stranger VIEWER has no access to a private file", user("VIEWER"), file("other"), null, false, null],
      ["global ADMIN cannot read another user's private file", user("ADMIN"), file("other"), null, false, null],
      ["anonymous has no access to a private file", null, file("other"), null, false, null],
      ["anonymous reads a public file as GUEST", null, file("other", "PUBLIC"), null, false, "GUEST"],
      ["anonymous ignores grants", null, file("other"), "EDITOR", true, null],
      ["VIEWER on a public file", user("VIEWER"), file("other", "PUBLIC"), null, false, "VIEWER"],
      ["EDITOR role on a public file is only VIEWER", user("EDITOR"), file("other", "PUBLIC"), null, false, "VIEWER"],
      ["GUEST role user on a public file", user("GUEST"), file("other", "PUBLIC"), null, false, "VIEWER"],
      ["global ADMIN moderates a public file", user("ADMIN"), file("other", "PUBLIC"), null, false, "ADMIN"],
      ["VIEWER grant on a private file", user("VIEWER"), file("other"), "VIEWER", false, "VIEWER"],
      ["EDITOR grant lifts a VIEWER above their system role", user("VIEWER"), file("other"), "EDITOR", false, "EDITOR"],
      ["ADMIN grant lifts a VIEWER to ADMIN", user("VIEWER"), file("other"), "ADMIN", false, "ADMIN"],
      ["a SUPERADMIN grant is clamped to ADMIN", user("VIEWER"), file("other"), "SUPERADMIN", false, "ADMIN"],
      ["system GUEST with an EDITOR grant stays VIEWER", user("GUEST"), file("other"), "EDITOR", false, "VIEWER"],
      ["system GUEST with an ADMIN grant stays VIEWER", user("GUEST"), file("other"), "ADMIN", false, "VIEWER"],
      ["system GUEST with a SUPERADMIN grant stays VIEWER", user("GUEST"), file("other"), "SUPERADMIN", false, "VIEWER"],
      ["system GUEST with a GUEST grant", user("GUEST"), file("other"), "GUEST", false, "GUEST"],
      ["the higher of grant and visibility wins (grant)", user("VIEWER"), file("other", "PUBLIC"), "EDITOR", false, "EDITOR"],
      ["the higher of grant and visibility wins (visibility)", user("ADMIN"), file("other", "PUBLIC"), "VIEWER", false, "ADMIN"],
      ["mention-restricted public file hides from non-mentioned VIEWER", user("VIEWER"), file("other", "PUBLIC", true), null, false, null],
      ["mention-restricted public file hides from non-mentioned global ADMIN", user("ADMIN"), file("other", "PUBLIC", true), null, false, null],
      ["mention-restricted public file is readable when mentioned", user("VIEWER"), file("other", "PUBLIC", true), null, true, "VIEWER"],
      ["mentioned global ADMIN moderates a restricted public file", user("ADMIN"), file("other", "PUBLIC", true), null, true, "ADMIN"],
      ["anonymous is blocked by the mention gate", null, file("other", "PUBLIC", true), null, true, null],
      ["explicit grants bypass the mention gate", user("VIEWER"), file("other", "PUBLIC", true), "EDITOR", false, "EDITOR"],
      ["mention on a private file grants nothing", user("VIEWER"), file("other", "PRIVATE", true), null, true, null],
    ] as const)("%s", (_label, caller, f, grant, mentioned, expected) => {
      expect(resolveAccess(caller, f, grant, mentioned)).toBe(expected);
    });
  });

  describe("accessibleFilesSql", () => {
    const LIVE = `f."deletedAt" IS NULL AND (f."expiresAt" IS NULL OR f."expiresAt" > NOW())`;

    it("restricts anonymous callers to live, public, unrestricted files with no parameters", () => {
      const sql = accessibleFilesSql(null);
      expect(sql.sql.startsWith(`${LIVE} AND f.visibility = 'PUBLIC' AND f."isMentionRestricted" = false`)).toBe(true);
      expect(sql.values).toEqual([]);
    });

    it("hides every file inside an isolated folder from anonymous callers", () => {
      const sql = accessibleFilesSql(null).sql.replace(/\s+/g, " ");
      expect(sql).toContain(
        `AND NOT EXISTS (SELECT 1 FROM folder iso WHERE iso.isolated AND (f."folderPath" = iso.path OR starts_with(f."folderPath", iso.path || '/')))`,
      );
    });

    it.each(["ADMIN", "EDITOR", "VIEWER", "GUEST"])("applies the isolation gate with membership exemptions for %s", (role) => {
      const sql = accessibleFilesSql({ id: "u1", role }).sql;
      expect(sql).toContain("FROM folder iso");
      expect(sql).toContain("iso.isolated");
      for (const exemption of [`iso."ownerId" IS DISTINCT FROM`, `iso."dedicatedUserId" IS DISTINCT FROM`, "group_member igm", "folder_permission ifp"]) {
        expect(sql).toContain(exemption);
      }
    });

    it("lets SUPERADMIN see every live file", () => {
      const sql = accessibleFilesSql({ id: "root", role: "SUPERADMIN" });
      expect(sql.sql).toBe(LIVE);
      expect(sql.values).toEqual([]);
    });

    it.each(["ADMIN", "EDITOR", "VIEWER", "GUEST"])("binds the user id as a parameter for %s", (role) => {
      const id = "u'; DROP TABLE file; --";
      const sql = accessibleFilesSql({ id, role });
      expect(sql.sql.startsWith(LIVE)).toBe(true);
      expect(sql.sql).not.toContain(id);
      expect(sql.values.length).toBeGreaterThan(0);
      expect(sql.values.every((v) => v === id)).toBe(true);
      for (const source of ["file_permission", "file_group_permission", "folder_permission", "file_mention"]) {
        expect(sql.sql).toContain(source);
      }
    });

    it("adds orphan-file management only for global ADMIN", () => {
      expect(accessibleFilesSql({ id: "a", role: "ADMIN" }).sql).toContain(`OR f."ownerId" IS NULL`);
      for (const role of ["EDITOR", "VIEWER", "GUEST"]) {
        expect(accessibleFilesSql({ id: "a", role }).sql).not.toContain(`f."ownerId" IS NULL`);
      }
    });

    it("binds the same number of parameters for every non-superadmin role", () => {
      const counts = ["ADMIN", "EDITOR", "VIEWER", "GUEST"].map((role) => accessibleFilesSql({ id: "x", role }).values.length);
      expect(new Set(counts).size).toBe(1);
    });
  });
});
