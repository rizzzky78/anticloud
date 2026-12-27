"use client";

import { useRef, useState } from "react";
import { CheckCircle2, Loader2, UploadCloud, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/lib/format";

interface RequestUploadFormProps {
  token: string;
  maxBytes: number;
  allowedExtensions: string[];
  uploadsLeft: number | null;
}

type ItemState = {
  name: string;
  size: number;
  status: "queued" | "uploading" | "done" | "error";
  progress: number;
  error?: string;
  /** Stored, and still awaiting its antivirus scan (plan/phase-25). */
  scanning?: boolean;
};

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function uploadOne(
  token: string,
  file: File,
  uploader: string,
  onProgress: (pct: number) => void,
): Promise<{ scanning: boolean }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/s/${encodeURIComponent(token)}/upload`, true);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.setRequestHeader("X-Display-Name", encodeURIComponent(file.name));
    if (uploader) xhr.setRequestHeader("X-Uploader-Name", encodeURIComponent(uploader));
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        let scanning = false;
        try {
          scanning = JSON.parse(xhr.responseText).scanStatus === "PENDING";
        } catch {
          /** A body without scan details is still a successful upload. */
        }
        return resolve({ scanning });
      }
      let message = "Upload failed";
      try {
        message = JSON.parse(xhr.responseText).message ?? message;
      } catch {
        // keep the generic message
      }
      reject(new Error(message));
    };
    xhr.onerror = () => reject(new Error("Network error"));
    xhr.send(file);
  });
}

/** Drop box for a file-request link: pick or drop files, upload one by one. */
export function RequestUploadForm({ token, maxBytes, allowedExtensions, uploadsLeft }: RequestUploadFormProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [uploader, setUploader] = useState("");
  const [items, setItems] = useState<ItemState[]>([]);
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [left, setLeft] = useState(uploadsLeft);

  const update = (index: number, patch: Partial<ItemState>) =>
    setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)));

  const start = async (files: File[]) => {
    if (busy || files.length === 0) return;
    const base = items.length;
    const queued: ItemState[] = files.map((f) => {
      let error: string | undefined;
      if (f.size === 0) error = "The file is empty";
      else if (f.size > maxBytes) error = `Larger than ${formatBytes(String(maxBytes))}`;
      else if (allowedExtensions.length > 0 && !allowedExtensions.includes(extensionOf(f.name))) {
        error = `Allowed types: ${allowedExtensions.join(", ")}`;
      }
      return { name: f.name, size: f.size, status: error ? "error" : "queued", progress: 0, error };
    });
    setItems((prev) => [...prev, ...queued]);
    setBusy(true);
    let remaining = left;
    for (let i = 0; i < files.length; i++) {
      if (queued[i].status === "error") continue;
      if (remaining !== null && remaining <= 0) {
        update(base + i, { status: "error", error: "Upload limit reached" });
        continue;
      }
      update(base + i, { status: "uploading" });
      try {
        const { scanning } = await uploadOne(token, files[i], uploader.trim(), (progress) =>
          update(base + i, { progress }),
        );
        update(base + i, { status: "done", progress: 100, scanning });
        if (remaining !== null) remaining -= 1;
      } catch (err) {
        update(base + i, { status: "error", error: err instanceof Error ? err.message : "Upload failed" });
      }
    }
    setLeft(remaining);
    setBusy(false);
    if (inputRef.current) inputRef.current.value = "";
  };

  const accept = allowedExtensions.length ? allowedExtensions.map((e) => `.${e}`).join(",") : undefined;
  const closed = left !== null && left <= 0;

  return (
    <div className="space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor="uploader-name" className="text-xs">Your name (optional)</Label>
        <Input
          id="uploader-name"
          value={uploader}
          maxLength={80}
          onChange={(e) => setUploader(e.target.value)}
          placeholder="So the owner knows who sent the files"
          disabled={busy}
        />
      </div>

      <label
        htmlFor="request-files"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (!closed) start(Array.from(e.dataTransfer.files));
        }}
        className={`flex min-h-40 cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
          dragging ? "border-primary bg-primary/5" : "border-border hover:bg-muted/40"
        } ${closed || busy ? "pointer-events-none opacity-60" : ""}`}
      >
        <UploadCloud className="size-8 text-muted-foreground" />
        <span className="text-sm font-medium">
          {closed ? "This link has reached its upload limit" : "Drop files here or tap to choose"}
        </span>
        <span className="text-xs text-muted-foreground">
          Up to {formatBytes(String(maxBytes))} per file
          {allowedExtensions.length > 0 ? ` · ${allowedExtensions.join(", ")}` : ""}
          {left !== null ? ` · ${left} upload${left === 1 ? "" : "s"} left` : ""}
        </span>
        <input
          ref={inputRef}
          id="request-files"
          type="file"
          multiple
          accept={accept}
          className="sr-only"
          disabled={closed || busy}
          onChange={(e) => start(Array.from(e.target.files ?? []))}
        />
      </label>

      {items.length > 0 && (
        <ScrollArea className="max-h-72 rounded-lg border">
        <ul className="divide-y" aria-live="polite">
          {items.map((it, i) => (
            <li key={i} className="space-y-1.5 px-3 py-2.5 text-sm">
              <div className="flex items-center gap-2">
                {it.status === "done" ? (
                  <CheckCircle2 className="size-4 shrink-0 text-primary" />
                ) : it.status === "error" ? (
                  <XCircle className="size-4 shrink-0 text-destructive" />
                ) : (
                  <Loader2 className={`size-4 shrink-0 text-muted-foreground ${it.status === "uploading" ? "animate-spin" : ""}`} />
                )}
                <span className="min-w-0 flex-1 truncate">{it.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{formatBytes(String(it.size))}</span>
              </div>
              {it.status === "uploading" && <Progress value={it.progress} className="h-1.5" />}
              {it.error && <p className="text-xs text-destructive">{it.error}</p>}
              {it.status === "done" && it.scanning && (
                <p className="text-xs text-muted-foreground">Uploaded · queued for a virus scan</p>
              )}
            </li>
          ))}
        </ul>
        </ScrollArea>
      )}

      {items.some((it) => it.status === "done") && !busy && (
        <p className="text-sm text-muted-foreground">
          Thanks! Your files were delivered.{" "}
          {closed ? "You can close this page." : "You can add more or close this page."}
        </p>
      )}
      {busy && (
        <Button type="button" variant="outline" className="w-full" disabled>
          <Loader2 className="mr-2 size-4 animate-spin" /> Uploading…
        </Button>
      )}
    </div>
  );
}
