"use client";

import { useState, useTransition } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { deleteFilePermanently } from "@/actions/file-config";
import { unwrap, type ActionResult } from "@/lib/result";

interface PermanentDeleteButtonProps {
  fileId: string;
  displayName: string;
  onDeleted: (fileId: string) => void;
  /** Server action that deletes the file; defaults to the recycle-bin flow. */
  deleteAction?: (payload: { fileId: string }) => Promise<ActionResult<unknown>>;
}

/** Confirm, then permanently delete a file (a soft-deleted one unless `deleteAction` says otherwise). */
export function PermanentDeleteButton({
  fileId,
  displayName,
  onDeleted,
  deleteAction = deleteFilePermanently,
}: PermanentDeleteButtonProps) {
  const [open, setOpen] = useState(false);
  const [isPending, startTransition] = useTransition();

  const handleConfirm = () => {
    startTransition(async () => {
      try {
        unwrap(await deleteAction({ fileId }));
        toast.success(`Permanently deleted "${displayName}"`);
        setOpen(false);
        onDeleted(fileId);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "Failed to delete file");
      }
    });
  };

  return (
    <>
      <Button
        variant="ghost"
        size="xs"
        onClick={() => setOpen(true)}
        disabled={isPending}
        aria-label={`Delete ${displayName} permanently`}
        className="h-10 min-w-10 cursor-pointer gap-1.5 px-2.5 text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8"
      >
        <Trash2 className="size-3.5" />
        <span className="hidden sm:inline">Delete</span>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              &quot;{displayName}&quot; and all of its stored data will be removed
              immediately. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={(e) => {
                e.preventDefault();
                handleConfirm();
              }}
              disabled={isPending}
            >
              {isPending ? <Loader2 className="size-4 animate-spin" /> : "Delete permanently"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
