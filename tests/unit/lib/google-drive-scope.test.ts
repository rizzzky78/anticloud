import { describe, expect, it } from "vitest";
import { DRIVE_SCOPE, hasDriveScope } from "@/lib/google-drive-scope";

describe("lib/google-drive-scope", () => {
  it("requests the drive.file scope only", () => {
    expect(DRIVE_SCOPE).toBe("https://www.googleapis.com/auth/drive.file");
  });

  it.each([
    [DRIVE_SCOPE, true],
    [`openid,email,${DRIVE_SCOPE}`, true],
    [`openid email ${DRIVE_SCOPE}`, true],
    [`openid, ${DRIVE_SCOPE} ,profile`, true],
    [`openid\t${DRIVE_SCOPE}\nprofile`, true],
    ["openid email profile", false],
    ["https://www.googleapis.com/auth/drive", false],
    [`${DRIVE_SCOPE}.readonly`, false],
    [DRIVE_SCOPE.toUpperCase(), false],
    ["", false],
    [null, false],
    [undefined, false],
  ])("hasDriveScope(%j) → %s", (scope, expected) => {
    expect(hasDriveScope(scope)).toBe(expected);
  });
});
