"use client";

import { useState, useTransition } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/responsive-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { setVisibility } from "@/actions/files";
import { errorMessage, unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { toast } from "sonner";

interface VisibilityDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  fileId: string;
  currentVisibility: "PUBLIC" | "PRIVATE";
  onSuccess: () => void;
}

export function VisibilityDialog({
  isOpen,
  onOpenChange,
  fileId,
  currentVisibility,
  onSuccess,
}: VisibilityDialogProps) {
  const [visibility, setVisibilityState] = useState<"PUBLIC" | "PRIVATE">(currentVisibility);
  const [isPending, startTransition] = useTransition();

  if (useChanged(isOpen, currentVisibility) && isOpen) setVisibilityState(currentVisibility);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();

    startTransition(async () => {
      try {
        unwrap(await setVisibility({ fileId, visibility }));
        toast.success("File visibility updated");
        onOpenChange(false);
        onSuccess();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to update visibility"));
      }
    });
  };

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>File Access & Visibility</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <Field>
            <FieldLabel htmlFor="visibility-select">Visibility</FieldLabel>
            <Select
              value={visibility}
              onValueChange={(val: "PUBLIC" | "PRIVATE") => setVisibilityState(val)}
              disabled={isPending}
            >
              <SelectTrigger id="visibility-select">
                <SelectValue placeholder="Select visibility" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="PRIVATE">Private (Only owner & explicit grants)</SelectItem>
                <SelectItem value="PUBLIC">Public (Anyone, including visitors not signed in)</SelectItem>
              </SelectContent>
            </Select>
          </Field>

          <DialogFooter className="flex gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={isPending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={isPending}>
              {isPending ? "Saving..." : "Save Settings"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
