"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { useChanged } from "@/hooks/use-changed";

/**
 * In-browser renderers for Office formats. The file is fetched once as bytes
 * from the app's own file endpoint and parsed locally, so nothing leaves the
 * app (no third-party "online viewer" needs a public URL).
 */

type BufferState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; data: ArrayBuffer };

function useFileBuffer(src: string): BufferState {
  const [state, setState] = useState<BufferState>({ status: "loading" });
  if (useChanged(src)) setState({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    fetch(src, { signal: controller.signal, credentials: "same-origin" })
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
        return res.arrayBuffer();
      })
      .then((data) => setState({ status: "ready", data }))
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.error("[office-preview] load failed:", err);
          setState({ status: "error" });
        }
      });
    return () => controller.abort();
  }, [src]);
  return state;
}

/**
 * Rendered office documents are untrusted markup: keep only http(s), mailto
 * and in-document links, and open external ones in a new, isolated tab.
 * (The page CSP already blocks inline script and `javascript:` URLs.)
 */
function scrubLinks(root: HTMLElement) {
  root.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((a) => {
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("#")) return;
    if (!/^(https?:|mailto:)/i.test(href)) {
      a.removeAttribute("href");
      return;
    }
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
  });
}

export function PreviewStatus({
  state,
  className,
  children,
}: {
  state: "loading" | "error";
  className?: string;
  children?: React.ReactNode;
}) {
  if (state === "loading") {
    return (
      <div
        className={cn(
          "flex h-60 w-full items-center justify-center rounded-lg border bg-muted/20",
          className,
        )}
      >
        <Loader2 className="size-6 animate-spin text-muted-foreground" />
        <span className="sr-only">Loading preview</span>
      </div>
    );
  }
  return (
    <div
      className={cn(
        "flex h-40 w-full items-center justify-center gap-2 rounded-lg border border-destructive/20 bg-destructive/5 px-4 text-center text-sm text-destructive",
        className,
      )}
    >
      <AlertCircle className="size-4 shrink-0" />
      {children ?? "Failed to load preview."}
    </div>
  );
}

interface OfficePreviewProps {
  src: string;
  /** Fill the parent's height instead of using the default capped height. */
  fill?: boolean;
}

const frame = (fill?: boolean) =>
  cn(
    "w-full overflow-auto rounded-lg border bg-muted/30",
    fill ? "h-full" : "max-h-[70dvh] sm:max-h-[600px]",
  );

/** DOCX via docx-preview. Legacy binary `.doc` is not supported. */
export function DocxPreview({ src, fill }: OfficePreviewProps) {
  const buffer = useFileBuffer(src);
  const ref = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (buffer.status !== "ready" || !el) return;
    let cancelled = false;
    setFailed(false);
    import("docx-preview")
      .then(({ renderAsync }) =>
        renderAsync(buffer.data, el, undefined, {
          className: "docx",
          inWrapper: true,
          breakPages: true,
          ignoreLastRenderedPageBreak: true,
          useBase64URL: true,
          renderComments: false,
        }),
      )
      .then(() => {
        if (!cancelled) scrubLinks(el);
      })
      .catch((err) => {
        console.error("[office-preview] docx render failed:", err);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      el.replaceChildren();
    };
  }, [buffer]);

  if (buffer.status !== "ready") return <PreviewStatus state={buffer.status} />;
  if (failed) return <PreviewStatus state="error">This document could not be rendered.</PreviewStatus>;
  // docx-preview pages are fixed-width (A4/Letter); scroll sideways on phones.
  return <div ref={ref} className={cn(frame(fill), "[&_.docx-wrapper]:bg-transparent! [&_.docx-wrapper]:p-2! sm:[&_.docx-wrapper]:p-6!")} />;
}

const MAX_ROWS = 1000;
const MAX_COLS = 50;

interface Sheet {
  name: string;
  rows: string[][];
  truncated: boolean;
}

/** XLSX / XLS / ODS / CSV via SheetJS, rendered as a plain React table (no HTML injection). */
export function SheetPreview({ src, fill }: OfficePreviewProps) {
  const buffer = useFileBuffer(src);
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(0);

  useEffect(() => {
    if (buffer.status !== "ready") return;
    let cancelled = false;
    import("xlsx")
      .then((XLSX) => {
        const wb = XLSX.read(buffer.data, {
          type: "array",
          sheetRows: MAX_ROWS + 1,
          cellFormula: false,
          cellHTML: false,
        });
        const parsed = wb.SheetNames.map((name) => {
          const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], {
            header: 1,
            raw: false,
            defval: "",
            /** From the first row and with the empty ones, so the row numbers match the file. */
            range: 0,
            blankrows: true,
          });
          const full = wb.Sheets[name]["!fullref"] ?? wb.Sheets[name]["!ref"];
          const cut = rows.length > MAX_ROWS || (!!full && XLSX.utils.decode_range(full).e.r >= MAX_ROWS);
          while (rows.length > 0 && rows[rows.length - 1].every((c) => c === "")) rows.pop();
          return {
            name,
            rows: rows.slice(0, MAX_ROWS).map((r) => r.slice(0, MAX_COLS).map((c) => String(c ?? ""))),
            truncated: cut || rows.some((r) => r.length > MAX_COLS),
          };
        });
        if (!cancelled) {
          setSheets(parsed);
          setActive(0);
        }
      })
      .catch((err) => {
        console.error("[office-preview] sheet parse failed:", err);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [buffer]);

  if (buffer.status !== "ready") return <PreviewStatus state={buffer.status} />;
  if (failed) return <PreviewStatus state="error">This spreadsheet could not be read.</PreviewStatus>;
  if (!sheets) return <PreviewStatus state="loading" />;

  const sheet = sheets[active];
  const width = Math.max(1, ...(sheet?.rows.map((r) => r.length) ?? [1]));

  return (
    <div className={cn("flex w-full flex-col gap-2", fill && "h-full min-h-0")}>
      {sheets.length > 1 && (
        <div role="tablist" aria-label="Sheets" className="flex gap-1 overflow-x-auto pb-1">
          {sheets.map((s, i) => (
            <button
              key={s.name}
              type="button"
              role="tab"
              aria-selected={i === active}
              onClick={() => setActive(i)}
              className={cn(
                "shrink-0 cursor-pointer rounded-md border px-3 py-1.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                i === active
                  ? "border-primary bg-primary/10 text-primary"
                  : "text-muted-foreground hover:bg-muted",
              )}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}
      <div className={cn(frame(fill), "bg-background", fill && "min-h-0 flex-1")}>
        {!sheet || sheet.rows.length === 0 ? (
          <p className="p-6 text-center text-sm text-muted-foreground italic">Sheet is empty</p>
        ) : (
          <table className="w-max min-w-full border-collapse text-xs">
            <tbody>
              {sheet.rows.map((row, r) => (
                <tr key={r} className={r === 0 ? "sticky top-0 bg-muted font-medium" : "even:bg-muted/30"}>
                  <th scope="row" className="sticky left-0 border-r border-b bg-muted px-2 py-1 text-right font-normal text-muted-foreground tabular-nums">
                    {r + 1}
                  </th>
                  {Array.from({ length: width }, (_, c) => (
                    <td key={c} className="max-w-xs truncate border-b border-r px-2 py-1" title={row[c]}>
                      {row[c] ?? ""}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {sheet?.truncated && (
        <p className="text-xs text-muted-foreground">
          Showing the first {MAX_ROWS} rows and {MAX_COLS} columns. Download the file to see everything.
        </p>
      )}
    </div>
  );
}

/** PPTX via pptx-preview, all slides stacked and scaled to the container width. */
export function SlidesPreview({ src, fill }: OfficePreviewProps) {
  const buffer = useFileBuffer(src);
  const ref = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (buffer.status !== "ready" || !el) return;
    let cancelled = false;
    let destroy: (() => void) | undefined;
    setFailed(false);
    // ponytail: slide size is fixed at mount; a resize re-renders only on remount.
    const width = Math.max(280, Math.min(el.clientWidth - 16, 1280));
    import("pptx-preview")
      .then(({ init }) => {
        if (cancelled) return;
        /** No height: a fixed one would cut off slides that are not 16:9. */
        const previewer = init(el, { width, mode: "list" });
        destroy = () => previewer.destroy();
        return previewer.preview(buffer.data);
      })
      .then(() => {
        if (!cancelled) scrubLinks(el);
      })
      .catch((err) => {
        console.error("[office-preview] slides render failed:", err);
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      destroy?.();
      el.replaceChildren();
    };
  }, [buffer]);

  if (buffer.status !== "ready") return <PreviewStatus state={buffer.status} />;
  if (failed) return <PreviewStatus state="error">This presentation could not be rendered.</PreviewStatus>;
  return <div ref={ref} className={cn(frame(fill), "flex justify-center p-2")} />;
}
