"use client";

import { useEffect, useState } from "react";
import { toDataURL } from "qrcode";
import { Check, Copy, Download, Loader2, Share } from "lucide-react";
import { toast } from "sonner";
import { useChanged } from "@/hooks/use-changed";
import { useClientValue } from "@/hooks/use-client-value";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Copy text to the clipboard with a transient "copied" state; resolves to whether it worked. */
export function useCopy(): [string | null, (key: string, text: string) => Promise<boolean>] {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
      return true;
    } catch {
      toast.error("Could not copy to clipboard");
      return false;
    }
  };
  return [copied, copy];
}

/** True when the browser offers the native share sheet (mostly mobile). */
export function useCanShare(): boolean {
  return useClientValue(() => typeof navigator.share === "function", false);
}

/** Open the native share sheet; a dismissed sheet is not an error. */
export async function nativeShare(url: string, title: string) {
  try {
    await navigator.share({ title, url });
  } catch (err) {
    if (err instanceof Error && err.name !== "AbortError") toast.error("Could not share the link");
  }
}

interface ShareLinkQrDialogProps {
  url: string | null;
  title: string;
  onOpenChange: (open: boolean) => void;
}

/** QR code for a share link, with copy, PNG download and native share. */
export function ShareLinkQrDialog({ url, title, onOpenChange }: ShareLinkQrDialogProps) {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [copied, copy] = useCopy();
  const canShare = useCanShare();

  if (useChanged(url)) setDataUrl(null);
  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    toDataURL(url, { width: 512, margin: 2, errorCorrectionLevel: "M" })
      .then((d) => !cancelled && setDataUrl(d))
      .catch(() => !cancelled && toast.error("Could not generate the QR code"));
    return () => {
      cancelled = true;
    };
  }, [url]);

  const fileName = `${title.replace(/[^\w.-]+/g, "_").slice(0, 60) || "share-link"}-qr.png`;

  return (
    <Dialog open={!!url} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>Scan to open</DialogTitle>
          <DialogDescription className="break-words">{title}</DialogDescription>
        </DialogHeader>
        <div className="flex aspect-square w-full items-center justify-center rounded-lg border bg-white p-3">
          {dataUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={dataUrl} alt={`QR code for ${title}`} className="size-full object-contain" />
          ) : (
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          )}
        </div>
        {url && <p className="break-all font-mono text-[11px] text-muted-foreground">{url}</p>}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Button variant="outline" onClick={() => url && copy("qr", url)}>
            {copied === "qr" ? <Check className="mr-2 size-4" /> : <Copy className="mr-2 size-4" />}
            Copy
          </Button>
          <Button variant="outline" asChild disabled={!dataUrl}>
            <a href={dataUrl ?? "#"} download={fileName}>
              <Download className="mr-2 size-4" /> PNG
            </a>
          </Button>
          {canShare && url && (
            <Button variant="outline" onClick={() => nativeShare(url, title)} className="col-span-2 sm:col-span-1">
              <Share className="mr-2 size-4" /> Share
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
