// Which in-app viewer renders a file, decided by MIME type and file extension.
// Client-safe (no server imports). Media and PDF need a matching stored MIME
// type, because the browser renders those straight from the response; text and
// office formats are fetched as bytes and parsed in the page, so the extension
// alone is enough for them.

export type FilePreviewKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "markdown"
  | "docx"
  | "sheet"
  | "slides"
  | "archive";

const TEXT_EXTENSIONS = new Set([
  "txt", "rst", "log", "json", "jsonc", "json5", "xml",
  "yml", "yaml", "toml", "ini", "cfg", "conf", "env", "properties", "sh", "bash",
  "zsh", "fish", "ps1", "bat", "cmd", "sql", "js", "mjs", "cjs", "ts", "tsx",
  "jsx", "css", "scss", "sass", "less", "html", "htm", "vue", "svelte", "astro",
  "py", "rb", "go", "rs", "java", "kt", "kts", "scala", "c", "h", "cpp", "cc",
  "hpp", "cs", "php", "swift", "dart", "lua", "r", "pl", "gradle", "dockerfile",
  "makefile", "gitignore", "editorconfig", "tex", "srt", "vtt", "graphql", "gql",
  "proto", "prisma", "tf", "hcl", "diff", "patch", "lock",
]);

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdx", "mkd"]);
const MARKDOWN_TYPES = new Set(["text/markdown", "text/x-markdown"]);
const DOCX_EXTENSIONS = new Set(["docx", "docm", "dotx", "dotm"]);
const SHEET_EXTENSIONS = new Set(["xlsx", "xlsm", "xlsb", "xls", "ods", "csv", "tsv"]);
const SLIDES_EXTENSIONS = new Set(["pptx", "ppsx", "pptm"]);

const ARCHIVE_EXTENSIONS = new Set(["zip", "tar", "tgz", "gz"]);

const DOCX_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-word.document.macroenabled.12",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
]);
const SHEET_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/vnd.ms-excel.sheet.macroenabled.12",
  "application/vnd.ms-excel.sheet.binary.macroenabled.12",
  "application/vnd.oasis.opendocument.spreadsheet",
  "text/csv",
  "text/tab-separated-values",
]);
const SLIDES_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  "application/vnd.ms-powerpoint.presentation.macroenabled.12",
]);
const TEXT_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-sh",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
]);
const ARCHIVE_TYPES = new Set([
  "application/zip",
  "application/x-zip-compressed",
  "application/x-tar",
  "application/gzip",
  "application/x-gzip",
]);
// Raster images the browser decodes; SVG renders safely through <img>.
const IMAGE_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif",
  "image/bmp", "image/x-icon", "image/vnd.microsoft.icon", "image/svg+xml",
]);

/** Largest archive opened in the browser, and the most it may unpack to: both sit in the tab's memory. */
export const ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;

/** Largest file each viewer will load in the browser. */
export const PREVIEW_MAX_BYTES: Record<FilePreviewKind, number> = {
  image: Infinity, // streamed by the browser
  video: Infinity,
  audio: Infinity,
  pdf: Infinity,
  text: 5 * 1024 * 1024,
  markdown: 5 * 1024 * 1024,
  docx: 30 * 1024 * 1024,
  sheet: 20 * 1024 * 1024,
  slides: 50 * 1024 * 1024,
  archive: ARCHIVE_MAX_BYTES,
};

/** True for an archive small enough to open in the browser. */
export function canOpenArchive(mimeType: string, name: string, size: number | string): boolean {
  return previewKindFor(mimeType, name) === "archive" && Number(size) <= ARCHIVE_MAX_BYTES;
}

export function fileExtension(name: string): string {
  const base = name.toLowerCase().split(/[\\/]/).pop() ?? "";
  /** Names without a dot ("Dockerfile", "Makefile") match whole, dotfiles (".env") without the dot. */
  return base.slice(base.lastIndexOf(".") + 1);
}

export function previewKindFor(mimeType: string, name: string): FilePreviewKind | null {
  const t = mimeType.split(";")[0].trim().toLowerCase();
  const ext = fileExtension(name);

  // Parsed formats first: browsers label `.ts` as video/mp2t and CSV as text.
  if (DOCX_TYPES.has(t) || DOCX_EXTENSIONS.has(ext)) return "docx";
  if (SHEET_TYPES.has(t) || SHEET_EXTENSIONS.has(ext)) return "sheet";
  if (SLIDES_TYPES.has(t) || SLIDES_EXTENSIONS.has(ext)) return "slides";
  if (MARKDOWN_TYPES.has(t) || MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (TEXT_EXTENSIONS.has(ext)) return "text";
  if (ARCHIVE_TYPES.has(t) || ARCHIVE_EXTENSIONS.has(ext)) return "archive";

  if (IMAGE_TYPES.has(t)) return "image";
  if (t.startsWith("video/")) return "video";
  if (t.startsWith("audio/")) return "audio";
  if (t === "application/pdf") return "pdf";
  if (t.startsWith("text/") || TEXT_TYPES.has(t)) return "text";
  return null;
}
