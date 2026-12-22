"use client";

import { useState, useTransition } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/responsive-dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { renameFile } from "@/actions/files";
import { errorMessage, unwrap } from "@/lib/result";
import { useChanged } from "@/hooks/use-changed";
import { toast } from "sonner";

interface RenameDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  fileId: string;
  currentName: string;
  onSuccess: () => void;
}

export function RenameDialog({
  isOpen,
  onOpenChange,
  fileId,
  currentName,
  onSuccess,
}: RenameDialogProps) {
  const [name, setName] = useState(currentName);
  const [isPending, startTransition] = useTransition();

  if (useChanged(isOpen, currentName) && isOpen) setName(currentName);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    startTransition(async () => {
      try {
        unwrap(await renameFile({ fileId, displayName: name.trim() }));
        toast.success("File renamed successfully");
        onOpenChange(false);
        onSuccess();
      } catch (err) {
        toast.error(errorMessage(err, "Failed to rename file"));
      }
    });
  };

  return (
    <Dialog open={isOpen} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Rename File</DialogTitle>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-4">
          <Field>
            <FieldLabel htmlFor="rename-input">New Name</FieldLabel>
            <Input
              id="rename-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Filename"
              disabled={isPending}
              autoFocus
            />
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
            <Button type="submit" disabled={isPending || !name.trim()}>
              {isPending ? "Renaming..." : "Save"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
