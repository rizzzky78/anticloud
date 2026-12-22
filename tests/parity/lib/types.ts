/**
 * Shapes shared by the parity harness (RUST_MIGRATION.md R13.1, gate G4): the recorded request
 * set, what the replayer captures per target, and the diffs between two captures.
 */

/** Who sends a request: a seeded account (scripts/seed.ts) or nobody. */
export type RoleKey = "superadmin" | "admin" | "viewer" | "guest" | "anon";

/** Seed usernames behind each signed-in role. They share the seed's `SEED_PASSWORD`. */
export const ROLE_USERNAMES: Record<Exclude<RoleKey, "anon">, string> = {
  superadmin: "raka",
  admin: "sinta.dewi",
  viewer: "nadia.rahman",
  guest: "lina.chen",
};

export const ROLES: RoleKey[] = ["superadmin", "admin", "viewer", "guest", "anon"];

/** A raw HTTP request to a path both stacks serve (`app/api/**` before R12, Rust after). */
export interface HttpRequestSpec {
  kind: "http";
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  /** JSON body. */
  json?: unknown;
  /** Deterministic binary body: `size` bytes of `fill` repeated (uploads). */
  bytes?: { size: number; fill: string };
  /** Fixed binary body (a tiny image for the avatar route). */
  base64?: string;
  /** Read headers only, then abort (SSE). */
  stream?: boolean;
}

/** A server-action call, the same export on both builds (components call these). */
export interface ActionRequestSpec {
  kind: "action";
  /** `actions/<file>.ts#<export>`. */
  action: string;
  args: unknown[];
}

/** Better-Auth username sign-in (disabled-account and wrong-password edge cases). */
export interface SignInRequestSpec {
  kind: "signin";
  username: string;
  /** `true` sends `SEED_PASSWORD`; otherwise this literal wrong password. */
  password: true | string;
}

export type RequestSpec = HttpRequestSpec | ActionRequestSpec | SignInRequestSpec;

/**
 * One recorded request. Strings may contain `{{saved.<name>}}` (a value captured earlier on the
 * same target) and `{{secret.cronSecret}}` (from the environment, never stored).
 */
export interface Entry {
  /** Stable, unique: `<area>.<what>#<role>`; accepted diffs match on it. */
  id: string;
  role: RoleKey;
  request: RequestSpec;
  /** OpenAPI operationIds this request exercises on the Rust side (coverage report). */
  covers?: string[];
  /** Capture values for later entries: name → dot path in the decoded body (`data.id`). */
  save?: Record<string, string>;
  note?: string;
}

export interface RequestSet {
  version: 1;
  recordedAt: string;
  /** Fixture ids the set was built from (same on both snapshot copies). */
  fixtures: Record<string, string>;
  entries: Entry[];
}

/** A response body after decoding, before masking. */
export type CapturedBody =
  | { type: "json"; value: unknown }
  | { type: "action"; value: unknown }
  | { type: "text"; value: string }
  | { type: "binary"; sha256: string; length: number }
  | { type: "stream" }
  | { type: "empty" };

export interface Capture {
  entry: string;
  status: number;
  /** Lower-cased names; `set-cookie` keeps every line. */
  headers: Record<string, string | string[]>;
  body: CapturedBody;
  /** Transport failure (connection refused, timeout); status is 0 then. */
  error?: string;
  /** For actions: the page path the call was posted to. */
  postedTo?: string;
}

export type DiffField = "status" | "code" | "transport" | `header:${string}` | "body";

export interface Diff {
  entry: string;
  field: DiffField;
  /** JSON path inside the body (`$.data[0].email`), for `body` diffs. */
  path?: string;
  a: unknown;
  b: unknown;
  /** Set when an accepted-diffs rule explains it. */
  accepted?: { reason: string; source: string };
}

/** One rule of `accepted-diffs.json`. Globs: `*` within a segment, `**` across, `[*]` any index. */
export interface AcceptedDiff {
  entry: string;
  field: string;
  path?: string;
  /** Optional exact values (JSON-equal) the two sides must hold for the rule to apply. */
  a?: unknown;
  b?: unknown;
  reason: string;
  /** Where the change is decided (hand-over note, plan section). */
  source: string;
}
