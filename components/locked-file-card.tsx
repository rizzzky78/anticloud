import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { getFileIcon } from "@/components/file-list-types";
import { UnlockForm } from "@/components/unlock-form";
import { formatBytes } from "@/lib/format";

/** Password prompt shown instead of a file until this browser unlocks it. */
export function LockedFileCard({
  file,
}: {
  file: { id: string; displayName: string; mimeType: string; size: string };
}) {
  const Icon = getFileIcon(file.mimeType);
  return (
    <Card className="w-full max-w-lg mx-auto">
      <CardHeader>
        <div className="flex items-start gap-3">
          <div className="rounded-lg border bg-muted/60 p-3">
            <Icon className="size-6 text-muted-foreground" />
          </div>
          <div className="min-w-0 space-y-1">
            <CardTitle className="break-words text-base leading-snug">
              {file.displayName}
            </CardTitle>
            <p className="text-xs text-muted-foreground">
              {formatBytes(file.size)} · {file.mimeType}
            </p>
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <UnlockForm kind="file" fileId={file.id} />
      </CardContent>
    </Card>
  );
}
