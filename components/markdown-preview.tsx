"use client";

import { useEffect, useMemo, useState, type ComponentPropsWithoutRef } from "react";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type Options as MarkdownOptions,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkFrontmatter from "remark-frontmatter";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import rehypeSlug from "rehype-slug";
import rehypeKatex from "rehype-katex";
import rehypeHighlight from "rehype-highlight";
import { ImageOff } from "lucide-react";
import "katex/dist/katex.min.css";
import { PreviewStatus } from "@/components/office-preview";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { useChanged } from "@/hooks/use-changed";

/**
 * Rendered Markdown (GFM, math, frontmatter, highlighted code). The file is
 * untrusted: raw HTML goes through rehype-sanitize (GitHub's allowlist), and
 * KaTeX / highlight.js run after it, so only their own generated markup is
 * added. MDX is shown as plain Markdown; JSX is never executed.
 */

type TextState = { status: "loading" } | { status: "error" } | { status: "ready"; text: string };

function useFileText(src: string): TextState {
  const [state, setState] = useState<TextState>({ status: "loading" });
  if (useChanged(src)) setState({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    fetch(src, { signal: controller.signal, credentials: "same-origin" })
      .then((res) => {
        if (!res.ok) throw new Error(String(res.status));
        return res.text();
      })
      .then((text) => setState({ status: "ready", text }))
      .catch((err) => {
        if (!controller.signal.aborted) {
          console.error("[markdown-preview] load failed:", err);
          setState({ status: "error" });
        }
      });
    return () => controller.abort();
  }, [src]);
  return state;
}

const CLOBBER_PREFIX = "user-content-";

// GitHub schema + the classes remark-math puts on math code, and data: images.
const schema: SanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [["className", /^language-./, "math-inline", "math-display"]],
  },
  protocols: {
    ...defaultSchema.protocols,
    src: [...(defaultSchema.protocols?.src ?? []), "data"],
  },
};

const remarkPlugins: MarkdownOptions["remarkPlugins"] = [
  remarkGfm,
  remarkMath,
  [remarkFrontmatter, ["yaml", "toml"]],
];
// Slug before sanitize so heading ids get the same clobber prefix as raw-HTML ids.
const rehypePlugins: MarkdownOptions["rehypePlugins"] = [
  rehypeRaw,
  rehypeSlug,
  [rehypeSanitize, schema],
  rehypeKatex,
  [rehypeHighlight, { detect: false }],
];
// Sanitize adds the prefix to footnote ids; keep remark-rehype from adding it twice.
const remarkRehypeOptions = { clobberPrefix: "" };

// react-markdown's default transform blanks every data: URL before the schema
// above sees it; keep embedded images (inert inside <img>), nothing else.
const urlTransform: MarkdownOptions["urlTransform"] = (url, key) =>
  key === "src" && /^data:image\//i.test(url) ? url : defaultUrlTransform(url);

const FRONTMATTER = /^(---|\+\+\+)\r?\n([\s\S]*?)\r?\n\1[ \t]*(?:\r?\n|$)/;

/** In-document anchors: ids were prefixed by sanitize, and the preview may live in a dialog. */
function scrollToAnchor(hash: string) {
  let id = hash.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    // keep the raw id
  }
  const target =
    document.getElementById(CLOBBER_PREFIX + id) ??
    (id.startsWith(CLOBBER_PREFIX) ? document.getElementById(id) : null);
  target?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function MarkdownLink({ href, children, node: _node, ...props }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) {
  if (href?.startsWith("#")) {
    return (
      <a
        {...props}
        href={href}
        onClick={(e) => {
          e.preventDefault();
          scrollToAnchor(href);
        }}
      >
        {children}
      </a>
    );
  }
  if (href && /^(https?:|mailto:)/i.test(href)) {
    return (
      <a {...props} href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    );
  }
  // Relative links point at files that don't exist in this app; other schemes are unsafe.
  return <span className="underline decoration-dotted">{children}</span>;
}

function MarkdownImage({ src, alt, node: _node, ...props }: ComponentPropsWithoutRef<"img"> & { node?: unknown }) {
  const [failed, setFailed] = useState(false);
  const safe = typeof src === "string" && /^(https?:|data:image\/)/i.test(src);
  if (!safe || failed) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-md border border-dashed bg-muted/40 px-2 py-1 align-middle text-xs text-muted-foreground not-prose">
        <ImageOff className="size-3.5 shrink-0" />
        {alt || "Image unavailable"}
      </span>
    );
  }
  // eslint-disable-next-line @next/next/no-img-element -- arbitrary user content, not optimizable
  return <img {...props} src={src} alt={alt ?? ""} loading="lazy" onError={() => setFailed(true)} />;
}

const components: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  table: ({ node: _node, ...props }) => (
    <div className="my-4 w-full overflow-x-auto">
      <table {...props} className="my-0" />
    </div>
  ),
};

function MarkdownBody({ text }: { text: string }) {
  const frontmatter = FRONTMATTER.exec(text)?.[2];
  return (
    <>
      {frontmatter !== undefined && frontmatter.trim() && (
        <details className="not-prose mb-6 rounded-lg border bg-muted/40 text-xs">
          <summary className="cursor-pointer select-none px-3 py-2 font-medium text-muted-foreground">
            Frontmatter
          </summary>
          <pre className="overflow-x-auto border-t px-3 py-2 font-mono leading-relaxed">{frontmatter}</pre>
        </details>
      )}
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        remarkRehypeOptions={remarkRehypeOptions}
        urlTransform={urlTransform}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </>
  );
}

export function MarkdownPreview({ src, fill }: { src: string; fill?: boolean }) {
  const file = useFileText(src);
  const [view, setView] = useState<"preview" | "source">("preview");
  const text = file.status === "ready" ? file.text : "";
  // Parsing is the expensive part; don't redo it when toggling back.
  const rendered = useMemo(() => <MarkdownBody text={text} />, [text]);

  if (file.status !== "ready") {
    return <PreviewStatus state={file.status} className={fill ? "h-full" : undefined} />;
  }

  return (
    <div
      className={cn(
        "flex w-full flex-col overflow-hidden rounded-lg border bg-background",
        fill ? "h-full" : "max-h-[70dvh] sm:max-h-[600px]",
      )}
    >
      <div className="flex shrink-0 items-center justify-end border-b bg-muted/30 px-2 py-1.5">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          spacing={0}
          value={view}
          onValueChange={(v) => v && setView(v as "preview" | "source")}
          aria-label="Markdown view"
        >
          <ToggleGroupItem value="preview" className="px-3 text-xs">
            Preview
          </ToggleGroupItem>
          <ToggleGroupItem value="source" className="px-3 text-xs">
            Source
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {!text.trim() ? (
          <p className="p-4 text-xs italic text-muted-foreground">File is empty</p>
        ) : view === "source" ? (
          <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs leading-relaxed select-text">
            {text}
          </pre>
        ) : (
          <article className="markdown-preview prose prose-sm sm:prose-base mx-auto max-w-4xl break-words px-4 py-5 sm:px-8 sm:py-6">
            {rendered}
          </article>
        )}
      </div>
    </div>
  );
}
