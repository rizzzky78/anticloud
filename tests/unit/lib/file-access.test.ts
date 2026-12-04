import { describe, expect, it } from "vitest";
import { assertNotReadOnly } from "@/lib/file-access";
import { AppError } from "@/lib/result";

describe("lib/file-access assertNotReadOnly", () => {
  it.each([
    ["SUPERADMIN"],
    ["ADMIN"],
    ["EDITOR"],
    ["VIEWER"],
    ["GUEST"],
    [null],
    [undefined],
  ])("allows any caller (%s) on a writable file", (role) => {
    expect(() => assertNotReadOnly({ isReadOnly: false }, role)).not.toThrow();
  });

  it("lets only SUPERADMIN through a read-only file", () => {
    expect(() => assertNotReadOnly({ isReadOnly: true }, "SUPERADMIN")).not.toThrow();
  });

  it.each([["ADMIN"], ["EDITOR"], ["VIEWER"], ["GUEST"], [null], [undefined], ["superadmin"]])(
    "blocks %s on a read-only file with READ_ONLY / 423",
    (role) => {
      let thrown: unknown;
      try {
        assertNotReadOnly({ isReadOnly: true }, role);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(AppError);
      expect(thrown).toMatchObject({ code: "READ_ONLY", status: 423, message: "This file is read-only" });
    },
  );
});
