"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Camera, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { authClient } from "@/lib/auth-client";

interface AvatarUploaderProps {
  image: string | null | undefined;
  name: string;
  initials: string;
}

/** Profile picture with upload / remove controls. */
export function AvatarUploader({ image, name, initials }: AvatarUploaderProps) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string | null>(image ?? null);
  const [busy, setBusy] = useState(false);

  const refreshSession = async () => {
    // Re-read the session so the sidebar and header pick up the new image.
    await authClient.getSession({ query: { disableCookieCache: true } });
    router.refresh();
  };

  const upload = async (file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      toast.error("Image must be 5 MB or smaller");
      return;
    }
    setBusy(true);
    try {
      const res = await fetch("/api/account/avatar", {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.message || "Upload failed");
      setPreview(body.image);
      toast.success("Profile picture updated");
      await refreshSession();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      const res = await fetch("/api/account/avatar", { method: "DELETE" });
      if (!res.ok) throw new Error("Failed to remove picture");
      setPreview(null);
      toast.success("Profile picture removed");
      await refreshSession();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to remove picture");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 min-[420px]:flex-row min-[420px]:items-center">
      <Avatar className="size-16 shrink-0 text-lg ring-1 ring-border">
        <AvatarImage src={preview ?? ""} alt={name} />
        <AvatarFallback className="bg-primary/10 font-bold text-primary">{initials}</AvatarFallback>
      </Avatar>
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5 max-sm:h-10"
            onClick={() => inputRef.current?.click()}
            disabled={busy}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Camera className="size-3.5" />}
            {preview ? "Change picture" : "Upload picture"}
          </Button>
          {preview && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="gap-1.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive max-sm:h-10"
              onClick={remove}
              disabled={busy}
            >
              <Trash2 className="size-3.5" />
              Remove
            </Button>
          )}
        </div>
        <p id="avatar-hint" className="text-xs text-muted-foreground">
          PNG, JPG, WebP, GIF or AVIF, up to 5 MB.
        </p>
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
        className="hidden"
        aria-label="Profile picture file"
        aria-describedby="avatar-hint"
        tabIndex={-1}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) upload(file);
        }}
      />
    </div>
  );
}
