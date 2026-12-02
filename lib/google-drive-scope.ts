/** OAuth scope for the Google Drive integration: files created by this app only. */
export const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";

/** Whether a stored Better-Auth `account.scope` (comma/space separated) grants Drive access. */
export function hasDriveScope(scope: string | null | undefined): boolean {
  return !!scope && scope.split(/[\s,]+/).includes(DRIVE_SCOPE);
}
