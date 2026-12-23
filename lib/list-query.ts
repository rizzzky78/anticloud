/** Longest search the list endpoints accept. */
export const SEARCH_MAX_LENGTH = 200;

/** The `q` search param of a list page, trimmed and bounded; empty when absent. */
export function searchTerm(param: string | string[] | undefined): string {
  return typeof param === "string" ? param.trim().slice(0, SEARCH_MAX_LENGTH) : "";
}

/** `path`, with `?q=` when there is something to search for. */
export function listUrl(path: string, q: string): string {
  return q ? `${path}?q=${encodeURIComponent(q)}` : path;
}
