/**
 * The request set: every shared HTTP route and every server action, per role, plus the edge
 * cases (validation, signed-out, forbidden, missing, gated, exhausted) and mutation chains whose
 * per-target ids are carried by `save` / `{{saved.*}}`.
 *
 * Values come from fixture discovery (ids) and from `scripts/seed.ts` (the seeded share-link
 * password `Acme-Legal-26`, folder paths, user names). Nothing here is a real credential: the
 * accounts' password is `SEED_PASSWORD`, read at replay time, and the one account this set creates
 * gets a throwaway password on a throwaway snapshot copy.
 *
 * Order matters: reads first (every role), then public HTTP, then mutation chains, then the
 * destructive and maintenance entries last, so a mutation never changes what a read saw.
 */

import type { Fixtures } from "./fixtures";
import { type Entry, ROLES, type RequestSpec, type RoleKey } from "./types";

export interface Catalog {
  entries: Entry[];
  /** Entries left out because a fixture was missing: id → missing fixture key. */
  skipped: Record<string, string>;
}

class MissingFixture extends Error {
  constructor(readonly key: string) {
    super(key);
  }
}

/** A throwaway 1×1 PNG for the avatar upload route. */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
/** Seeded password of the "Acme - signed NDA" share link (scripts/seed.ts). */
const NDA_LINK_PASSWORD = "Acme-Legal-26";
/** Seeded access password of "Signed NDA - Acme Logistics.pdf" (scripts/seed.ts). */
const NDA_FILE_PASSWORD = "acme2026";
/** Fixed future instant so both targets store the same expiry. */
const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2001-01-01T00:00:00.000Z";

export function buildCatalog(fx: Fixtures): Catalog {
  const entries: Entry[] = [];
  const skipped: Record<string, string> = {};
  const ids = new Set<string>();
  const f = (key: string): string => {
    const v = fx[key];
    if (!v) throw new MissingFixture(key);
    return v;
  };

  const add = (id: string, role: RoleKey, build: () => RequestSpec, extra: Partial<Entry> = {}) => {
    const full = `${id}#${role}`;
    if (ids.has(full)) throw new Error(`duplicate entry id ${full}`);
    ids.add(full);
    try {
      entries.push({ id: full, role, request: build(), ...extra });
    } catch (err) {
      if (err instanceof MissingFixture) skipped[full] = err.key;
      else throw err;
    }
  };
  const action = (file: string, name: string, ...args: unknown[]): RequestSpec => ({
    kind: "action",
    action: `actions/${file}.ts#${name}`,
    args,
  });
  const get = (path: string, query?: Record<string, string>, headers?: Record<string, string>): RequestSpec => ({
    kind: "http",
    method: "GET",
    path,
    query,
    headers,
  });
  const everyRole = (id: string, build: () => RequestSpec) => {
    for (const role of ROLES) add(id, role, build);
  };

  /** Sign-in edges (Better-Auth stays in Next.js; the disabled check is the shared hook). */
  add("auth.signin.disabled-account", "anon", () => ({ kind: "signin", username: "oliver.grant", password: true }));
  add("auth.signin.wrong-password", "anon", () => ({ kind: "signin", username: "nadia.rahman", password: "parity-wrong-password" }));
  add("auth.signin.unknown-user", "anon", () => ({ kind: "signin", username: "parity.nobody", password: "parity-wrong-password" }));

  /** Reads, every role. */
  everyRole("users.search", () => action("users", "searchUsers", "na"));
  everyRole("users.search.too-short", () => action("users", "searchUsers", "a"));
  everyRole("users.list", () => action("users", "getUsers"));
  everyRole("groups.list", () => action("groups", "listGroups"));
  everyRole("groups.get", () => action("groups", "getGroup", { groupId: f("group.marketing") }));
  everyRole("groups.file-grants", () => action("groups", "getFileGroupPermissions", { fileId: f("file.launchDeck") }));
  everyRole("roles.file-grants", () => action("roles", "getFilePermissions", { fileId: f("file.launchDeck") }));
  everyRole("share-links.list.file", () => action("share-links", "listShareLinks", { fileId: f("file.launchDeck") }));
  everyRole("share-links.list.folder", () =>
    action("share-links", "listShareLinks", { folderPath: "/Marketing/Campaigns/2026 Q4", kind: "FOLDER" }),
  );
  everyRole("share-links.list.request", () =>
    action("share-links", "listShareLinks", { folderPath: "/Inbox/Client Uploads", kind: "REQUEST" }),
  );
  everyRole("share-links.activity", () => action("share-links", "getShareLinkActivity", { linkId: f("link.agencyReview") }));
  everyRole("share-links.email-enabled", () => action("share-links", "getShareEmailEnabled"));
  everyRole("audit.list", () => action("audit", "getAuditLogs", {}));
  everyRole("audit.list.filtered", () => action("audit", "getAuditLogs", { action: "user.create", limit: 5 }));
  everyRole("integrity.get", () => action("duplicates", "getFileIntegrity", { fileId: f("file.hero") }));
  everyRole("folders.info", () => action("folders", "getFolderInfo", { path: "/Marketing" }));
  everyRole("folders.targets", () => action("folders", "listFolderTargets"));
  everyRole("folders.check-upload", () => action("folders", "checkUploadTarget", { path: "/Marketing" }));
  everyRole("folders.conflicts", () =>
    action("folders", "findUploadConflicts", { entries: [{ folderPath: "/Marketing", name: "IMG_2048.jpg" }] }),
  );
  everyRole("folders.shares", () => action("folders", "listFolderShares", { path: f("folderShare.path") }));
  everyRole("drive.status", () => action("google-drive", "getDriveStatus"));
  everyRole("drive.file-state", () => action("google-drive", "getFileDriveState", { fileId: f("file.hero") }));
  everyRole("jobs.get", () => action("jobs", "getJob", { jobId: f("job.any") }));
  everyRole("notes.current", () => action("notes", "getCurrentNote", { fileId: f("file.launchBrief") }));
  everyRole("notes.history", () => action("notes", "getNoteHistory", { fileId: f("file.launchBrief") }));
  everyRole("notifications.list", () => action("notifications", "getNotifications", {}));
  everyRole("notifications.unread-count", () => action("notifications", "getUnreadCount"));
  everyRole("scan.status", () => action("scan-status", "getScanStatus", { fileId: f("file.hero") }));
  everyRole("search.query", () => action("search", "search", { query: "report" }));
  everyRole("search.mime-filter", () => action("search", "search", { query: "", filters: { mimeType: "image/jpeg" } }));
  everyRole("versions.list", () => action("versions", "getFileVersions", { fileId: f("file.versioned") }));

  /** Reads with missing or malformed targets. */
  add("groups.get.unknown", "viewer", () => action("groups", "getGroup", { groupId: "parity-missing" }));
  add("roles.file-grants.unknown", "viewer", () => action("roles", "getFilePermissions", { fileId: "parity-missing" }));
  add("notes.current.unknown", "viewer", () => action("notes", "getCurrentNote", { fileId: "parity-missing" }));
  add("folders.info.invalid-path", "viewer", () => action("folders", "getFolderInfo", { path: "../etc" }));
  add("users.search.too-long", "viewer", () => action("users", "searchUsers", "x".repeat(201)));
  add("audit.list.bad-page", "superadmin", () => action("audit", "getAuditLogs", { page: 0 }));
  add("search.too-long", "viewer", () => action("search", "search", { query: "x".repeat(257) }));
  add("notifications.list.bad-limit", "viewer", () => action("notifications", "getNotifications", { limit: 1000 }));

  /** File bytes (app/api/files/[id]). */
  const file = (ref: string) => `/api/files/${f(`file.${ref}`)}`;
  for (const role of ["anon", "viewer", "superadmin"] as const) {
    add("bytes.public", role, () => get(file("welcome")));
    add("bytes.private-other", role, () => get(file("handbook")));
    add("bytes.password-locked", role, () => get(file("nda")));
    add("bytes.mention-restricted", role, () => get(file("reviewGuide")));
    add("bytes.trashed", role, () => get(file("untitled")));
  }
  add("bytes.download", "anon", () => get(file("welcome"), { download: "1" }));
  add("bytes.preview-image", "anon", () => get(file("laptop"), { preview: "1" }));
  add("bytes.svg-csp", "anon", () => get(file("svgLogo")));
  add("bytes.html-as-text", "viewer", () => get(file("newsletter")));
  add("bytes.expiring", "viewer", () => get(file("wristband")));
  add("bytes.unowned", "admin", () => get(file("legacy")));
  add("bytes.range.head", "anon", () => get(file("bunny"), undefined, { range: "bytes=0-1023" }));
  add("bytes.range.open-ended", "anon", () => get(file("bunny"), undefined, { range: "bytes=1000-" }));
  add("bytes.range.unsatisfiable", "anon", () => get(file("bunny"), undefined, { range: "bytes=999999999999-" }));
  add("bytes.range.malformed", "anon", () => get(file("bunny"), undefined, { range: "lines=1-2" }));
  add("bytes.unknown", "viewer", () => get("/api/files/parity-missing"));
  add("bytes.permanent", "anon", () => get(`/api/files/p/${f("file.welcome.permanentToken")}`));
  add("bytes.permanent.pdf", "anon", () => get(`/api/files/p/${f("file.attention.permanentToken")}`));
  add("bytes.permanent.unknown", "anon", () => get("/api/files/p/parity-missing-token-0000000000"));
  for (const role of ["anon", "superadmin"] as const) {
    add("bytes.version", role, () => get(`/api/files/${f("file.versioned")}/versions/${f("version.any")}`));
  }

  /** Listings (app/api/files). */
  add("list.folder.public", "anon", () => get("/api/files", { view: "folder" }));
  add("list.folder.marketing", "viewer", () => get("/api/files", { view: "folder", folderPath: "/Marketing" }));
  add("list.folder.sorted", "viewer", () => get("/api/files", { view: "folder", folderPath: "/Design/Photography", sort: "name", dir: "asc" }));
  add("list.starred", "viewer", () => get("/api/files", { view: "starred" }));
  add("list.recent", "viewer", () => get("/api/files", { view: "recent" }));
  add("list.trash", "viewer", () => get("/api/files", { view: "trash" }));
  add("list.trash", "superadmin", () => get("/api/files", { view: "trash" }));
  add("list.search", "viewer", () => get("/api/files", { view: "search", q: "launch" }));
  add("list.starred", "anon", () => get("/api/files", { view: "starred" }));
  add("list.bad-view", "viewer", () => get("/api/files", { view: "parity" }));
  add("list.bad-cursor", "viewer", () => get("/api/files", { view: "folder", cursor: "not-a-cursor" }));

  /** Other shared routes. */
  add("tags.autocomplete", "viewer", () => get("/api/tags/autocomplete", { q: "a" }));
  add("tags.autocomplete", "anon", () => get("/api/tags/autocomplete", { q: "a" }));
  add("tags.autocomplete.no-query", "viewer", () => get("/api/tags/autocomplete"));
  add("avatars.user", "anon", () => get(`/api/avatars/${f("user.nadia")}`));
  add("avatars.unknown", "anon", () => get("/api/avatars/parity-missing"));
  add("events.stream", "viewer", () => ({ kind: "http", method: "GET", path: "/api/notifications/stream", stream: true }));
  add("events.stream", "anon", () => ({ kind: "http", method: "GET", path: "/api/notifications/stream", stream: true }));
  add("metrics.no-bearer", "anon", () => get("/api/metrics"));
  add("metrics.wrong-bearer", "anon", () => get("/api/metrics", undefined, { authorization: "Bearer parity-wrong-secret" }));
  add("metrics.bearer", "anon", () => get("/api/metrics", undefined, { authorization: "Bearer {{secret.cronSecret}}" }));
  add("cron.expire.no-bearer", "anon", () => get("/api/cron/expire"));
  add("jobs.download", "superadmin", () => get(`/api/jobs/${f("job.archive")}/download`));
  add("jobs.download", "viewer", () => get(`/api/jobs/${f("job.archive")}/download`));
  add("jobs.download", "guest", () => get(`/api/jobs/${f("job.archive")}/download`));
  add("jobs.download", "anon", () => get(`/api/jobs/${f("job.archive")}/download`));
  add("jobs.download.unknown", "superadmin", () => get("/api/jobs/parity-missing/download"));

  /** Public share routes (app/api/s/[token]) and the open / OTP actions. */
  const share = (ref: string, suffix = "") => `/api/s/${f(`link.${ref}.token`)}${suffix}`;
  add("share.file.download", "anon", () => get(share("research")));
  add("share.file.preview", "anon", () => get(share("research"), { preview: "1" }));
  add("share.file.view-only", "anon", () => get(share("agencyReview")));
  add("share.file.view-only.preview", "anon", () => get(share("agencyReview"), { preview: "1" }));
  add("share.folder.zip", "anon", () => get(share("pressKit", "/zip")));
  add("share.folder.root", "anon", () => get(share("pressKit")));
  add("share.file.exhausted", "anon", () => get(share("oneTime")));
  add("share.file.expired", "anon", () => get(share("oldBudget")));
  add("share.file.revoked", "anon", () => get(share("wrongRecipient")));
  add("share.file.view-capped", "anon", () => get(share("teaser"), { preview: "1" }));
  add("share.unknown", "anon", () => get("/api/s/parity-missing-token-0000000000"));
  add("share.gated.before-open", "anon", () => get(share("ndaLink")));
  add("share.open.invalid", "anon", () => action("share-links", "openShareLink", { token: "" }));
  add("share.open.wrong-password", "anon", () =>
    action("share-links", "openShareLink", { token: f("link.ndaLink.token"), password: "parity-wrong" }),
  );
  add("share.open.right-password", "anon", () =>
    action("share-links", "openShareLink", { token: f("link.ndaLink.token"), password: NDA_LINK_PASSWORD }),
  );
  add("share.gated.after-open", "anon", () => get(share("ndaLink")));
  add("share.otp.not-otp-link", "anon", () => action("share-links", "sendShareOtp", { token: f("link.research.token") }));
  add("share.otp.invalid", "anon", () => action("share-links", "sendShareOtp", { token: "" }));
  add("share.drop.upload", "anon", () => ({
    kind: "http",
    method: "POST",
    path: share("clientDrop", "/upload"),
    headers: { "content-type": "application/pdf", "x-display-name": "parity-drop.pdf", "x-uploader-name": "Parity" },
    bytes: { size: 2048, fill: "%PDF-1.4 parity " },
  }));
  add("share.drop.wrong-type", "anon", () => ({
    kind: "http",
    method: "POST",
    path: share("clientDrop", "/upload"),
    headers: { "content-type": "application/x-msdownload", "x-display-name": "parity.exe" },
    bytes: { size: 64, fill: "MZ" },
  }));
  add("share.drop.on-file-link", "anon", () => ({
    kind: "http",
    method: "POST",
    path: share("research", "/upload"),
    headers: { "content-type": "text/plain", "x-display-name": "parity.txt" },
    bytes: { size: 16, fill: "x" },
  }));

  /** Validation, signed-out and forbidden edges of mutations (nothing changes). */
  add("groups.create.invalid", "admin", () => action("groups", "createGroup", { name: "x" }));
  add("groups.create.signed-out", "anon", () => action("groups", "createGroup", { name: "Parity" }));
  add("groups.create.forbidden", "viewer", () => action("groups", "createGroup", { name: "Parity Forbidden" }));
  add("users.quota.not-int", "admin", () => action("users", "setUserQuota", { userId: f("user.nadia"), quotaMb: 1.5 }));
  add("users.quota.on-superadmin", "admin", () => action("users", "setUserQuota", { userId: f("user.raka"), quotaMb: 5 }));
  add("users.quota.unknown", "admin", () => action("users", "setUserQuota", { userId: "parity-missing", quotaMb: null }));
  add("users.quota.forbidden", "viewer", () => action("users", "setUserQuota", { userId: f("user.yuki"), quotaMb: 5 }));
  add("roles.system.to-superadmin", "admin", () => action("roles", "setSystemRole", { userId: f("user.yuki"), newRole: "SUPERADMIN" }));
  add("roles.system.on-superadmin", "admin", () => action("roles", "setSystemRole", { userId: f("user.raka"), newRole: "VIEWER" }));
  add("roles.system.self", "admin", () => action("roles", "setSystemRole", { userId: f("user.sinta"), newRole: "VIEWER" }));
  add("roles.system.editor", "superadmin", () => action("roles", "setSystemRole", { userId: f("user.yuki"), newRole: "EDITOR" }));
  add("roles.system.forbidden", "viewer", () => action("roles", "setSystemRole", { userId: f("user.yuki"), newRole: "ADMIN" }));
  add("roles.grant.bad-role", "viewer", () =>
    action("roles", "grantFileRole", { fileId: f("file.hero"), targetUserId: f("user.yuki"), role: "OWNER" }),
  );
  add("roles.grant.past-expiry", "viewer", () =>
    action("roles", "grantFileRole", { fileId: f("file.hero"), targetUserId: f("user.yuki"), role: "VIEWER", expiresAt: PAST }),
  );
  add("roles.grant.to-owner", "superadmin", () =>
    action("roles", "grantFileRole", { fileId: f("file.hero"), targetUserId: f("user.nadia"), role: "VIEWER" }),
  );
  add("roles.grant.not-manager", "guest", () =>
    action("roles", "grantFileRole", { fileId: f("file.hero"), targetUserId: f("user.yuki"), role: "VIEWER" }),
  );
  add("roles.leave.nothing", "guest", () => action("roles", "leaveShare", { fileId: f("file.hero") }));
  add("admin.create.signed-out", "anon", () =>
    action("admin-users", "createUserAccount", { name: "X", email: "x@northwind.example", password: "parity-throwaway-26" }),
  );
  add("admin.create.forbidden", "viewer", () =>
    action("admin-users", "createUserAccount", { name: "X", email: "x@northwind.example", password: "parity-throwaway-26" }),
  );
  add("admin.create.invalid", "admin", () =>
    action("admin-users", "createUserAccount", { name: " ", email: "nope", password: "short" }),
  );
  add("admin.create.superadmin-by-admin", "admin", () =>
    action("admin-users", "createUserAccount", { name: "X", email: "x@northwind.example", password: "parity-throwaway-26", role: "SUPERADMIN" }),
  );
  add("admin.create.email-taken", "admin", () =>
    action("admin-users", "createUserAccount", { name: "X", email: "nadia.rahman@northwind.example", password: "parity-throwaway-26" }),
  );
  add("admin.disable.self", "admin", () => action("admin-users", "setUserDisabled", { userId: f("user.sinta"), disabled: true }));
  add("admin.disable.superadmin", "admin", () => action("admin-users", "setUserDisabled", { userId: f("user.raka"), disabled: true }));
  add("admin.disable.unknown", "admin", () => action("admin-users", "setUserDisabled", { userId: "parity-missing", disabled: true }));
  add("admin.reset.short", "admin", () => action("admin-users", "resetUserPassword", { userId: f("user.yuki"), password: "short" }));
  add("admin.delete.transfer-self", "admin", () =>
    action("admin-users", "deleteUserAccount", { userId: f("user.oliver"), transferToUserId: f("user.oliver") }),
  );
  add("admin.delete.transfer-unknown", "admin", () =>
    action("admin-users", "deleteUserAccount", { userId: f("user.oliver"), transferToUserId: "parity-missing" }),
  );
  add("share-links.create.invalid", "viewer", () => action("share-links", "createShareLink", { kind: "FILE" }));
  add("share-links.create.short-password", "viewer", () =>
    action("share-links", "createShareLink", { kind: "FILE", fileId: f("file.hero"), password: "abc" }),
  );
  add("share-links.create.root-folder", "viewer", () => action("share-links", "createShareLink", { kind: "FOLDER", folderPath: "/" }));
  add("share-links.create.not-manager", "guest", () => action("share-links", "createShareLink", { kind: "FILE", fileId: f("file.hero") }));
  add("share-links.create.signed-out", "anon", () => action("share-links", "createShareLink", { kind: "FILE", fileId: f("file.hero") }));
  add("share-links.email.no-recipients", "viewer", () =>
    action("share-links", "shareByEmail", { link: { kind: "FILE", fileId: f("file.hero") }, emails: [] }),
  );
  add("share-links.update.unknown", "viewer", () => action("share-links", "updateShareLink", { linkId: "parity-missing", label: "x" }));
  add("tags.add.invalid", "viewer", () => action("tags", "addTag", { fileId: f("file.hero"), value: "bad tag!" }));
  add("tags.add.signed-out", "anon", () => action("tags", "addTag", { fileId: f("file.hero"), value: "parity" }));
  add("tags.add.forbidden", "guest", () => action("tags", "addTag", { fileId: f("file.hero"), value: "parity" }));
  add("notes.save.forbidden", "guest", () => action("notes", "saveNote", { fileId: f("file.launchBrief"), body: "x" }));
  add("stars.set.signed-out", "anon", () => action("stars", "setStarred", { fileId: f("file.hero"), starred: true }));
  add("files.rename.empty", "viewer", () => action("files", "renameFile", { fileId: f("file.desk"), displayName: "   " }));
  add("files.rename.forbidden", "guest", () => action("files", "renameFile", { fileId: f("file.desk"), displayName: "x.jpg" }));
  add("files.visibility.bad", "viewer", () => action("files", "setVisibility", { fileId: f("file.desk"), visibility: "SECRET" }));
  add("files.bulk-delete.empty", "viewer", () => action("file-config", "bulkSoftDeleteFiles", { fileIds: [] }));
  add("files.recover.forbidden", "viewer", () => action("file-config", "recoverFile", { fileId: f("file.untitled") }));
  add("files.password.too-short", "viewer", () => action("file-config", "setFilePassword", { fileId: f("file.desk"), password: "abc" }));
  add("folders.create.invalid-name", "viewer", () => action("folders", "createFolder", { parentPath: "/Marketing", name: ".." }));
  add("folders.create.forbidden", "guest", () => action("folders", "createFolder", { parentPath: "/Finance", name: "Parity" }));
  add("scan.rescan.forbidden", "viewer", () => action("scan", "rescanFile", { fileId: f("file.hero") }));
  add("jobs.retry.forbidden", "admin", () => action("jobs", "retryDeadJob", { jobId: f("job.any") }));
  add("drive.link.disabled-or-owner", "viewer", () => action("google-drive", "linkFileToDrive", { fileId: f("file.hero"), sharing: "PRIVATE" }));
  add("drive.unlink.not-linked", "viewer", () => action("google-drive", "unlinkFileFromDrive", { fileId: f("file.hero"), removeCopy: false }));
  add("drive.disconnect", "viewer", () => action("google-drive", "disconnectGoogleDrive", { removeCopies: false }));
  add("drive.retry-failed", "viewer", () => action("google-drive", "retryFailedDriveSyncs"));
  add("bulk.signed-out", "anon", () => ({ kind: "http", method: "POST", path: "/api/files/bulk-download", json: { fileIds: [f("file.hero")] } }));
  add("bulk.invalid", "viewer", () => ({ kind: "http", method: "POST", path: "/api/files/bulk-download", json: { fileIds: [] } }));
  add("upload.signed-out", "anon", () => ({
    kind: "http",
    method: "POST",
    path: "/api/files/upload",
    headers: { "content-type": "text/plain", "x-display-name": "parity.txt", "x-folder-path": "/Marketing" },
    bytes: { size: 16, fill: "x" },
  }));
  add("upload.forbidden-folder", "guest", () => ({
    kind: "http",
    method: "POST",
    path: "/api/files/upload",
    headers: { "content-type": "text/plain", "x-display-name": "parity.txt", "x-folder-path": "/Finance/Reports" },
    bytes: { size: 16, fill: "x" },
  }));
  add("upload.empty-name", "viewer", () => ({
    kind: "http",
    method: "POST",
    path: "/api/files/upload",
    headers: { "content-type": "text/plain", "x-display-name": "", "x-folder-path": "/Marketing" },
    bytes: { size: 16, fill: "x" },
  }));

  /** Mutation chains (each restores what it changes where it can). */
  add("stars.set", "viewer", () => action("stars", "setStarred", { fileId: f("file.hero"), starred: true }));
  /** `isStarred` has no caller, so neither build ships it: read the star back from the listing. */
  add("stars.after-set", "viewer", () => get("/api/files", { view: "starred" }));
  add("stars.unset", "viewer", () => action("stars", "setStarred", { fileId: f("file.hero"), starred: false }));
  add("tags.add", "viewer", () => action("tags", "addTag", { fileId: f("file.hero"), value: "parity" }));
  add("tags.add.again", "viewer", () => action("tags", "addTag", { fileId: f("file.hero"), value: "parity" }));
  add("tags.remove", "viewer", () => action("tags", "removeTag", { fileId: f("file.hero"), value: "parity" }));
  add("notes.save", "viewer", () => action("notes", "saveNote", { fileId: f("file.launchBrief"), body: "Parity note" }));
  add("notes.after-save", "viewer", () => action("notes", "getCurrentNote", { fileId: f("file.launchBrief") }));
  add("mentions.add", "viewer", () => action("mentions", "addMention", { fileId: f("file.launchBrief"), mentionedUserId: f("user.alex") }));
  add("mentions.remove", "viewer", () => action("mentions", "removeMention", { fileId: f("file.launchBrief"), mentionedUserId: f("user.alex") }));
  add("notifications.mark-read", "viewer", () => action("notifications", "markAsRead", { notificationId: f("notification.viewer") }));
  add("notifications.mark-all-read", "viewer", () => action("notifications", "markAllRead"));

  add("groups.create", "admin", () => action("groups", "createGroup", { name: "Parity Group", description: "Created by the parity harness" }), {
    save: { groupId: "data.groupId" },
  });
  add("groups.create.duplicate", "admin", () => action("groups", "createGroup", { name: "Parity Group" }));
  add("groups.add-member", "admin", () => action("groups", "addGroupMember", { groupId: "{{saved.groupId}}", userId: f("user.nadia") }));
  add("groups.set-manager", "admin", () =>
    action("groups", "setGroupManager", { groupId: "{{saved.groupId}}", userId: f("user.nadia"), isManager: true }),
  );
  add("groups.get.created", "viewer", () => action("groups", "getGroup", { groupId: "{{saved.groupId}}" }));
  add("groups.update.by-manager", "viewer", () =>
    action("groups", "updateGroup", { groupId: "{{saved.groupId}}", name: "Parity Group 2", description: "" }),
  );
  add("groups.grant-file", "viewer", () =>
    action("groups", "grantGroupRole", { fileId: f("file.hero"), groupId: "{{saved.groupId}}", role: "VIEWER", expiresAt: FUTURE }),
  );
  add("groups.file-grants.after-grant", "viewer", () => action("groups", "getFileGroupPermissions", { fileId: f("file.hero") }));
  add("groups.revoke-file", "viewer", () => action("groups", "revokeGroupRole", { fileId: f("file.hero"), groupId: "{{saved.groupId}}" }));
  add("groups.leave", "viewer", () => action("groups", "removeGroupMember", { groupId: "{{saved.groupId}}", userId: f("user.nadia") }));
  add("groups.delete.forbidden", "viewer", () => action("groups", "deleteGroup", { groupId: "{{saved.groupId}}" }));
  add("groups.delete", "admin", () => action("groups", "deleteGroup", { groupId: "{{saved.groupId}}" }));

  add("roles.grant", "viewer", () =>
    action("roles", "grantFileRole", { fileId: f("file.hero"), targetUserId: f("user.alex"), role: "EDITOR", expiresAt: FUTURE }),
  );
  add("roles.file-grants.after-grant", "viewer", () => action("roles", "getFilePermissions", { fileId: f("file.hero") }));
  add("roles.revoke", "viewer", () => action("roles", "revokeFileRole", { fileId: f("file.hero"), targetUserId: f("user.alex") }));

  add("share-links.create.file", "viewer", () =>
    action("share-links", "createShareLink", { kind: "FILE", fileId: f("file.hero"), label: "Parity link", password: "parity-pw", maxViews: 3 }),
    { save: { fileLinkId: "data.id" } },
  );
  add("share-links.update.clear", "viewer", () =>
    action("share-links", "updateShareLink", { linkId: "{{saved.fileLinkId}}", label: "", password: "", maxViews: null }),
  );
  add("share-links.regenerate", "viewer", () => action("share-links", "regenerateShareLink", { linkId: "{{saved.fileLinkId}}" }));
  add("share-links.activity.created", "viewer", () => action("share-links", "getShareLinkActivity", { linkId: "{{saved.fileLinkId}}" }));
  add("share-links.revoke", "viewer", () => action("share-links", "revokeShareLink", { linkId: "{{saved.fileLinkId}}" }));
  add("share-links.update.revoked", "viewer", () => action("share-links", "updateShareLink", { linkId: "{{saved.fileLinkId}}", label: "x" }));
  add("share-links.resend.not-emailed", "viewer", () => action("share-links", "resendShareEmail", { linkId: f("link.agencyReview") }));
  add("share-links.create.folder", "viewer", () =>
    action("share-links", "createShareLink", { kind: "FOLDER", folderPath: "/Marketing/Campaigns/2026 Q4", expiresAt: FUTURE }),
    { save: { folderLinkId: "data.id" } },
  );
  add("share-links.revoke.folder", "viewer", () => action("share-links", "revokeShareLink", { linkId: "{{saved.folderLinkId}}" }));
  add("share-links.create.request", "viewer", () =>
    action("share-links", "createShareLink", {
      kind: "REQUEST",
      folderPath: "/Inbox/Client Uploads",
      maxUploads: 5,
      maxUploadMb: 10,
      allowedExtensions: ["PDF", ".jpg", "jpg"],
    }),
    { save: { requestLinkId: "data.id" } },
  );
  add("share-links.revoke.request", "viewer", () => action("share-links", "revokeShareLink", { linkId: "{{saved.requestLinkId}}" }));

  add("files.rename", "viewer", () => action("files", "renameFile", { fileId: f("file.desk"), displayName: "desk-flatlay (parity).jpg" }));
  add("files.rename.back", "viewer", () => action("files", "renameFile", { fileId: f("file.desk"), displayName: "desk-flatlay.jpg" }));
  add("files.move", "viewer", () => action("files", "moveFile", { fileId: f("file.desk"), folderPath: "/Marketing" }));
  add("files.move.back", "viewer", () => action("files", "moveFile", { fileId: f("file.desk"), folderPath: "/Design/Photography" }));
  add("files.visibility.public", "viewer", () => action("files", "setVisibility", { fileId: f("file.desk"), visibility: "PUBLIC" }));
  add("bytes.made-public", "anon", () => get(file("desk")));
  add("files.visibility.private", "viewer", () => action("files", "setVisibility", { fileId: f("file.desk"), visibility: "PRIVATE" }));
  add("files.ttl.set", "viewer", () => action("file-config", "setTTL", { fileId: f("file.desk"), expiresAt: FUTURE }));
  add("files.ttl.clear", "viewer", () => action("file-config", "setTTL", { fileId: f("file.desk"), expiresAt: null }));
  add("files.read-only.on", "viewer", () => action("file-config", "setReadOnly", { fileId: f("file.desk"), isReadOnly: true }));
  add("files.rename.read-only", "viewer", () => action("files", "renameFile", { fileId: f("file.desk"), displayName: "blocked.jpg" }));
  add("files.read-only.off", "viewer", () => action("file-config", "setReadOnly", { fileId: f("file.desk"), isReadOnly: false }));
  add("files.mention-restricted.on", "viewer", () => action("file-config", "setMentionRestricted", { fileId: f("file.desk"), isMentionRestricted: true }));
  add("files.mention-restricted.off", "viewer", () => action("file-config", "setMentionRestricted", { fileId: f("file.desk"), isMentionRestricted: false }));
  add("files.permanent-token.create", "viewer", () => action("file-config", "generatePermanentToken", { fileId: f("file.desk") }));
  add("files.permanent-token.revoke", "viewer", () => action("file-config", "revokePermanentToken", { fileId: f("file.desk") }));
  add("files.password.set", "viewer", () => action("file-config", "setFilePassword", { fileId: f("file.desk"), password: "parity-pw" }));
  add("files.unlock.wrong", "anon", () => action("file-config", "unlockFile", { fileId: f("file.desk"), password: "nope" }));
  add("files.unlock.right", "admin", () => action("file-config", "unlockFile", { fileId: f("file.desk"), password: "parity-pw" }));
  add("files.password.clear", "viewer", () => action("file-config", "setFilePassword", { fileId: f("file.desk"), password: null }));
  add("files.unlock.seeded", "guest", () => action("file-config", "unlockFile", { fileId: f("file.nda"), password: NDA_FILE_PASSWORD }));
  add("bytes.after-unlock", "guest", () => get(file("nda")));
  add("files.soft-delete", "viewer", () => action("file-config", "softDeleteFile", { fileId: f("file.desk") }));
  add("bytes.soft-deleted", "viewer", () => get(file("desk")));
  add("files.restore", "viewer", () => action("file-config", "restoreFile", { fileId: f("file.desk") }));
  add("files.recover", "superadmin", () => action("file-config", "recoverFile", { fileId: f("file.untitled") }));
  add("files.compress", "viewer", () => action("compress", "compress", { fileId: f("file.launchBrief") }));
  add("files.promote.forbidden", "guest", () => action("compress", "promoteDerivative", { derivativeId: f("file.derivative") }));

  add("folders.create", "viewer", () => action("folders", "createFolder", { parentPath: "/Marketing", name: "Parity Folder" }));
  add("folders.create.duplicate", "viewer", () => action("folders", "createFolder", { parentPath: "/Marketing", name: "Parity Folder" }));
  add("folders.rename", "viewer", () => action("folders", "renameFolder", { path: "/Marketing/Parity Folder", name: "Parity Folder 2" }));
  add("folders.share", "viewer", () =>
    action("folders", "shareFolder", { path: "/Marketing/Parity Folder 2", targetType: "user", targetId: f("user.yuki"), role: "VIEWER", expiresAt: FUTURE }),
  );
  add("folders.shares.created", "viewer", () => action("folders", "listFolderShares", { path: "/Marketing/Parity Folder 2" }), {
    save: { folderShareId: "data.0.id" },
  });
  add("folders.share.revoke", "viewer", () => action("folders", "revokeFolderShare", { shareId: "{{saved.folderShareId}}" }));
  add("folders.configure", "superadmin", () =>
    action("folders", "configureFolder", { path: "/Marketing/Parity Folder 2", target: null }),
  );
  add("folders.move", "viewer", () => action("folders", "moveFolder", { path: "/Marketing/Parity Folder 2", newParentPath: "/Design" }));
  add("folders.move.into-self", "viewer", () =>
    action("folders", "moveFolder", { path: "/Design/Parity Folder 2", newParentPath: "/Design/Parity Folder 2" }),
  );
  add("folders.delete", "viewer", () => action("folders", "deleteFolder", { path: "/Design/Parity Folder 2" }));

  add("upload", "viewer", () => ({
    kind: "http",
    method: "POST",
    path: "/api/files/upload",
    headers: { "content-type": "text/plain", "x-display-name": "parity-upload.txt", "x-folder-path": "/Marketing" },
    bytes: { size: 4096, fill: "parity upload " },
  }), { save: { uploadedId: "id" } });
  add("upload.duplicate-content", "viewer", () => ({
    kind: "http",
    method: "POST",
    path: "/api/files/upload",
    headers: { "content-type": "text/plain", "x-display-name": "parity-upload-copy.txt", "x-folder-path": "/Marketing" },
    bytes: { size: 4096, fill: "parity upload " },
  }));
  add("bytes.uploaded", "viewer", () => get("/api/files/{{saved.uploadedId}}"));
  add("replace", "viewer", () => ({
    kind: "http",
    method: "PUT",
    path: "/api/files/{{saved.uploadedId}}/replace",
    headers: { "content-type": "text/plain" },
    bytes: { size: 2048, fill: "parity replaced " },
  }));
  add("versions.after-replace", "viewer", () => action("versions", "getFileVersions", { fileId: "{{saved.uploadedId}}" }));
  add("replace.forbidden", "guest", () => ({
    kind: "http",
    method: "PUT",
    path: "/api/files/{{saved.uploadedId}}/replace",
    headers: { "content-type": "text/plain" },
    bytes: { size: 16, fill: "x" },
  }));
  add("bulk.queue", "viewer", () => ({ kind: "http", method: "POST", path: "/api/files/bulk-download", json: { fileIds: [f("file.hero"), "{{saved.uploadedId}}"] } }));
  add("avatar.upload", "guest", () => ({ kind: "http", method: "POST", path: "/api/account/avatar", headers: { "content-type": "image/png" }, base64: PNG_1X1 }));
  add("avatar.upload.not-image", "guest", () => ({ kind: "http", method: "POST", path: "/api/account/avatar", headers: { "content-type": "text/plain" }, bytes: { size: 16, fill: "x" } }));
  add("avatar.remove", "guest", () => ({ kind: "http", method: "DELETE", path: "/api/account/avatar" }));
  add("avatar.signed-out", "anon", () => ({ kind: "http", method: "DELETE", path: "/api/account/avatar" }));

  add("admin.create", "admin", () =>
    action("admin-users", "createUserAccount", {
      name: "Parity User",
      email: "Parity.User@northwind.example",
      username: "Parity.User",
      password: "parity-throwaway-26",
    }),
    { save: { createdUserId: "data.userId" } },
  );
  add("admin.create.duplicate", "admin", () =>
    action("admin-users", "createUserAccount", { name: "Parity User", email: "parity.user@northwind.example", password: "parity-throwaway-26" }),
  );
  add("auth.signin.created-account", "anon", () => ({ kind: "signin", username: "parity.user", password: "parity-throwaway-26" }));
  add("users.search.created", "viewer", () => action("users", "searchUsers", "parity"));
  add("admin.quota", "admin", () => action("users", "setUserQuota", { userId: "{{saved.createdUserId}}", quotaMb: 5 }));
  add("admin.role", "admin", () => action("roles", "setSystemRole", { userId: "{{saved.createdUserId}}", newRole: "GUEST" }));
  add("admin.disable", "admin", () =>
    action("admin-users", "setUserDisabled", { userId: "{{saved.createdUserId}}", disabled: true, reason: " parity check " }),
  );
  add("auth.signin.after-disable", "anon", () => ({ kind: "signin", username: "parity.user", password: "parity-throwaway-26" }));
  add("admin.enable", "admin", () => action("admin-users", "setUserDisabled", { userId: "{{saved.createdUserId}}", disabled: false }));
  add("admin.reset-password", "admin", () =>
    action("admin-users", "resetUserPassword", { userId: "{{saved.createdUserId}}", password: "parity-throwaway-27" }),
  );
  add("auth.signin.old-password", "anon", () => ({ kind: "signin", username: "parity.user", password: "parity-throwaway-26" }));
  add("admin.sign-out", "admin", () => action("admin-users", "signOutUserEverywhere", { userId: "{{saved.createdUserId}}" }));
  add("users.list.after-changes", "admin", () => action("users", "getUsers"));
  add("admin.delete", "admin", () =>
    action("admin-users", "deleteUserAccount", { userId: "{{saved.createdUserId}}", transferToUserId: f("user.sinta") }),
  );
  add("admin.sign-out.deleted", "admin", () => action("admin-users", "signOutUserEverywhere", { userId: "{{saved.createdUserId}}" }));

  /** Superadmin consoles and maintenance, last. */
  add("scan.rescan", "superadmin", () => action("scan", "rescanFile", { fileId: f("file.hero") }));
  add("scan.rescan-failed", "superadmin", () => action("scan", "rescanFailed"));
  add("scan.release", "superadmin", () => action("scan", "releaseFile", { fileId: f("file.infected") }));
  add("jobs.retry-dead", "superadmin", () => action("jobs", "retryDeadJob", { jobId: f("job.dead") }));
  add("jobs.retry-not-dead", "superadmin", () => action("jobs", "retryDeadJob", { jobId: f("job.archive") }));
  add("versions.restore", "superadmin", () => action("versions", "restoreVersion", { versionId: f("version.any") }));
  add("versions.delete", "superadmin", () => action("versions", "deleteVersion", { versionId: f("version.any") }));
  add("versions.delete.again", "superadmin", () => action("versions", "deleteVersion", { versionId: f("version.any") }));
  add("files.delete-permanently", "viewer", () => action("file-config", "deleteFilePermanently", { fileId: "{{saved.uploadedId}}" }));
  add("bytes.deleted-permanently", "viewer", () => get("/api/files/{{saved.uploadedId}}"));
  add("cron.expire.wrong-bearer", "anon", () => get("/api/cron/expire", undefined, { authorization: "Bearer parity-wrong-secret" }));
  add("cron.expire", "anon", () => get("/api/cron/expire", undefined, { authorization: "Bearer {{secret.cronSecret}}" }));

  return { entries, skipped };
}
