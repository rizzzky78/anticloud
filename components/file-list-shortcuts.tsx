"use client";

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/responsive-dialog";
import { Kbd, KbdGroup } from "@/components/ui/kbd";

/** Mirrors hooks/use-file-selection; keep both in step. */
const SHORTCUTS: { keys: string[][]; label: string; changesFiles?: boolean }[] = [
  { keys: [["Click"]], label: "Select a file" },
  { keys: [["Double-click"], ["Enter"]], label: "Open the file" },
  { keys: [["Ctrl", "Click"]], label: "Add or remove a file from the selection" },
  { keys: [["Shift", "Click"]], label: "Select a range" },
  { keys: [["↑"], ["↓"], ["←"], ["→"]], label: "Move and select" },
  { keys: [["Shift", "Arrow"]], label: "Extend the selection" },
  { keys: [["Ctrl", "Arrow"]], label: "Move without changing the selection" },
  { keys: [["Home"], ["End"]], label: "First or last file" },
  { keys: [["Space"]], label: "Select or deselect the focused file" },
  { keys: [["Ctrl", "A"]], label: "Select all loaded files" },
  { keys: [["Esc"]], label: "Clear the selection" },
  { keys: [["Delete"]], label: "Move selected files to the Recycle Bin", changesFiles: true },
  { keys: [["F2"]], label: "Rename the focused file", changesFiles: true },
  { keys: [["U"]], label: "Upload files", changesFiles: true },
  { keys: [["?"]], label: "Show this list" },
];

export function FileListShortcutsDialog({
  open,
  onOpenChange,
  readOnly = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Leaves out the shortcuts that change files. */
  readOnly?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>On a Mac, use ⌘ in place of Ctrl.</DialogDescription>
        </DialogHeader>
        <dl className="divide-y text-sm">
          {SHORTCUTS.filter((s) => !readOnly || !s.changesFiles).map(({ keys, label }) => (
            <div key={label} className="flex items-center justify-between gap-4 py-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="flex shrink-0 items-center gap-1.5">
                {keys.map((combo, i) => (
                  <KbdGroup key={i}>
                    {combo.map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </KbdGroup>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}
