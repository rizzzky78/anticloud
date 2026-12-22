import type { components } from "./schema";

/**
 * Shared TS views of the Rust API DTOs (generated `schema.d.ts`), under the names the
 * components used when these types lived in the server `lib/*` modules (RUST_MIGRATION.md
 * R12.5). Type-only plus a few pure mappers, so client components may import it.
 *
 * Two gaps between the generated types and what components expect are closed here, once:
 * 1. utoipa marks every Rust `Option<T>` as optional (`x?: T | null`), but serde always emits
 *    `null` for `None`, so the field is present on the wire. `Present<T>` states that.
 * 2. Rust declares the antivirus gate reason and a listing row's visibility as plain strings;
 *    `ScanBlock` and `Visibility` are their unions.
 * Data reaching a component goes through a `to*` mapper below at its boundary (page, action
 * or JSON page parser) instead of casts in every component.
 */

type Schemas = components["schemas"];

/** A generated DTO with its optional-nullable fields made required (`x: T | null`). */
export type Present<T> = { [K in keyof T]-?: Exclude<T[K], undefined> };

/** Antivirus verdict of stored content; `null` = never scanned. */
export type ScanStatus = Schemas["ScanStatus"];
/** Where a `PENDING` scan stands. */
export type ScanPhase = Schemas["ScanPhase"];
/** Why the antivirus gate withholds content from a viewer; `null` = not withheld. */
export type ScanBlock = "INFECTED" | "SCAN_PENDING" | null;

/** Snapshot of a file row (`objectKey` blanked before it reaches a browser). */
export type FileMetaRecord = Present<Schemas["FileMetaRecord"]>;
/**
 * One file of a listing. `starred` stays optional, as components read "unknown" from it (no
 * star button); Rust always sends it. `bucket` is absent on search hits, which list the same way.
 */
export type FileListEntry = Omit<
  Present<Schemas["FileListEntry"]>,
  "bucket" | "contentBlocked" | "starred" | "visibility"
> & {
  bucket?: string;
  contentBlocked: ScanBlock;
  visibility: Schemas["Visibility"];
  starred?: boolean;
};
/** A labelled group of listing entries (`today`, `2024-03`, `all`, …). */
export type FileBucket = Omit<Schemas["FileBucket"], "files"> & { files: FileListEntry[] };
/** One keyset page of the folder, public, starred or recent view. */
export interface FilePage {
  buckets: FileBucket[];
  nextCursor: string | null;
  prevCursor: string | null;
}
/** One recycle-bin row. */
export type DeletedFileEntry = Present<Schemas["DeletedFileEntry"]>;
/** One recycle-bin page. */
export type DeletedFilePage = Present<Schemas["DeletedFilePage"]>;
/** A readable file with the same content hash. */
export type DuplicateFile = Present<Schemas["DuplicateFile"]>;
/** One historical version of a file. */
export type FileVersionEntry = Omit<Present<Schemas["FileVersionEntry"]>, "scanBlocked"> & {
  scanBlocked: ScanBlock;
};
/** Owner shown on a search hit. */
export type SearchOwner = Present<Schemas["SearchOwner"]>;
/** One search hit. */
export type SearchResult = Omit<Present<Schemas["SearchResult"]>, "contentBlocked" | "owner"> & {
  contentBlocked: ScanBlock;
  owner: SearchOwner | null;
};
/** One search page; `nextCursor` is `null` on the last page. */
export interface SearchPage {
  results: SearchResult[];
  nextCursor: string | null;
}
/** A file shared with the caller. */
export type SharedWithMeEntry = Present<Schemas["SharedWithMeEntry"]>;
/** A file the caller shares out. */
export type SharedByMeEntry = Present<Schemas["SharedByMeEntry"]>;
/** A folder shared with the caller. */
export type SharedFolderEntry = Present<Schemas["SharedFolderEntry"]>;

/**
 * The `Present` view of a generated DTO. Only the static type changes: Rust serializes every
 * `None` as `null`, never by omitting the key.
 */
export function present<T>(dto: T): Present<T> {
  return dto as Present<T>;
}

/** The gate reason as its union; anything else is "not withheld". */
export function toScanBlock(value: string | null | undefined): ScanBlock {
  return value === "INFECTED" || value === "SCAN_PENDING" ? value : null;
}

/** A listing row with its gate reason and visibility narrowed; anything but PUBLIC is private. */
export function toFileListEntry(entry: Schemas["FileListEntry"]): FileListEntry {
  return {
    ...present(entry),
    contentBlocked: toScanBlock(entry.contentBlocked),
    visibility: entry.visibility === "PUBLIC" ? "PUBLIC" : "PRIVATE",
  };
}

/** A listing bucket with its rows mapped. */
export function toFileBucket(bucket: Schemas["FileBucket"]): FileBucket {
  return { ...bucket, files: bucket.files.map(toFileListEntry) };
}

/** A listing page with its rows mapped and absent cursors as `null`. */
export function toFilePage(page: Schemas["FilePage"]): FilePage {
  return {
    buckets: page.buckets.map(toFileBucket),
    nextCursor: page.nextCursor ?? null,
    prevCursor: page.prevCursor ?? null,
  };
}

/** A version row with its gate reason narrowed. */
export function toFileVersionEntry(entry: Schemas["FileVersionEntry"]): FileVersionEntry {
  return { ...present(entry), scanBlocked: toScanBlock(entry.scanBlocked) };
}

/** A search hit with its gate reason narrowed and owner present. */
export function toSearchResult(result: Schemas["SearchResult"]): SearchResult {
  return {
    ...present(result),
    contentBlocked: toScanBlock(result.contentBlocked),
    owner: result.owner ? present(result.owner) : null,
  };
}

/** A search page with its hits mapped and an absent cursor as `null`. */
export function toSearchPage(page: Schemas["SearchPage"]): SearchPage {
  return { results: page.results.map(toSearchResult), nextCursor: page.nextCursor ?? null };
}
