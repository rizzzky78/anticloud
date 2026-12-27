/** Formats gzip cannot shrink; the same list as `backend/crates/core/src/compression.rs`. */
const COMPRESSED_TYPES = new Set([
  "application/gzip",
  "application/x-gzip",
  "application/zip",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/vnd.rar",
  "application/x-bzip2",
  "application/x-xz",
  "application/zstd",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

/** Whether the server refuses to compress this type, so the page does not offer it. */
export function isAlreadyCompressed(mimeType: string): boolean {
  const type = mimeType.split(";")[0].trim().toLowerCase();
  return (
    COMPRESSED_TYPES.has(type) ||
    type.startsWith("video/") ||
    (type.startsWith("audio/") && type !== "audio/wav" && type !== "audio/x-wav")
  );
}
