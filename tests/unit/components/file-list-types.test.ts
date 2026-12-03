import { describe, expect, it } from "vitest";
import {
  FileArchiveIcon,
  FileAudioIcon,
  FileCode2Icon,
  FileIcon,
  FileImageIcon,
  FileTextIcon,
  FileVideoIcon,
} from "lucide-react";
import { getFileIcon } from "@/components/file-list-types";

describe("components/file-list-types getFileIcon", () => {
  it.each([
    ["image/png", FileImageIcon, "image"],
    ["IMAGE/JPEG", FileImageIcon, "image"],
    ["image/svg+xml", FileImageIcon, "image"],
    ["video/mp4", FileVideoIcon, "video"],
    ["audio/mpeg", FileAudioIcon, "audio"],
    ["text/plain", FileTextIcon, "text"],
    ["text/html", FileTextIcon, "text"], // text/* wins over the html code check
    ["application/pdf", FileTextIcon, "text"],
    ["application/msword", FileTextIcon, "text"],
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", FileTextIcon, "text"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", FileTextIcon, "text"],
    ["application/vnd.oasis.opendocument.text", FileTextIcon, "text"],
    ["application/javascript", FileCode2Icon, "code"],
    ["application/typescript", FileCode2Icon, "code"],
    ["application/json", FileCode2Icon, "code"],
    ["application/xhtml+xml", FileCode2Icon, "code"],
    ["application/xml", FileCode2Icon, "code"],
    ["application/x-yaml", FileCode2Icon, "code"],
    ["application/toml", FileCode2Icon, "code"],
    ["application/zip", FileArchiveIcon, "archive"],
    ["application/gzip", FileArchiveIcon, "archive"],
    ["application/x-tar", FileArchiveIcon, "archive"],
    ["application/vnd.rar", FileArchiveIcon, "archive"],
    ["application/x-7z-compressed", FileArchiveIcon, "archive"],
    ["application/java-archive", FileArchiveIcon, "archive"],
    ["application/octet-stream", FileIcon, "generic"],
    ["", FileIcon, "generic"],
  ])("%j → %s icon (%s)", (mime, icon) => {
    expect(getFileIcon(mime)).toBe(icon);
  });
});
