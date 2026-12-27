---
page: Files
route: /files
root: ../../../README.md
related:
  - ../files/[id]/README.md
  - ../search/README.md
  - ../trash/README.md
---

# Files

**Route / access:** `/files`, the default landing page after sign-in (and the app's root `/` redirects here). Reached via the "Anticloud" logo or "Files" link in the sidebar.
**Part of:** [Project root README](../../../README.md)

## Purpose

The main file browser — where a user views, uploads, organizes, and manages their files and folders.

## What the user sees

A breadcrumb trail at the top showing the current folder path, and below it a file listing built from date-grouped buckets (e.g. Today, Yesterday, This Week) with a toggle between list and grid view. Each row/card shows a file icon, name, and metadata. A persistent left sidebar shows the Anticloud logo, an "Upload File" button, main navigation (Files, Recent, Starred, Shared, Groups, Search, Notifications, Recycle Bin, Storage, Public files), a Tools section (compress images, remove background), an Admin section (for admins/superadmins), Settings, and the signed-in user's avatar/name. More files load while scrolling to the end of the list.

## What the user can do

- Upload new files via the sidebar "Upload File" button (opens an upload dialog).
- Navigate into subfolders and back up via breadcrumbs.
- Pick the upload destination from a searchable folder list, or name a new subfolder that is created when the upload starts; the choice is permission-checked before you can submit.
- Make a folder **dedicated** (New folder → "Dedicated folder", or the folder menu → "Dedicated settings"): assign it to one person or group with Viewer, Editor or Manager access, and optionally **isolate** it so only the owner, the dedicated person/group, people the folder itself is shared with and superadmins can see anything inside — even public files. Only the folder owner or a superadmin can change these settings.
- Switch between list and grid view.
- Select files like in a desktop file manager: click selects, Ctrl/⌘+click adds or removes, Shift+click selects a range, clicking blank space clears. Checkboxes work too. Bulk-download the selection as a ZIP or bulk soft-delete it.
- Double-click a file (or press Enter) to open it in the viewer; on touch screens a tap opens it, or toggles it once something is selected. Middle-click the name to open its [file detail page](../files/[id]/README.md) in a new tab.
- Use the keyboard: arrows move and select (Shift extends, Ctrl moves without selecting), Home/End, Space toggles, Ctrl+A selects all loaded files, Esc clears, Delete moves the selection to the Recycle Bin (after confirming), F2 renames, U opens the upload dialog and ? (or the keyboard button) lists every shortcut.
- When an upload would land next to a file of the exact same name, choose per file (or for all remaining) to Replace it with a new version, Keep both (the upload is renamed to "name (1).ext") or Skip it.
- Choose the sort order; it stays while moving between folders.

## States & feedback

- Bulk downloads of more than 50 files or 500 MB are queued as a background job with a toast confirming it was enqueued; smaller ones download immediately. The ZIP holds a `manifest.txt` that names every file left out and why.
- A confirmation dialog appears before bulk-deleting selected files.
- An empty state is shown when a folder has no files.

## Flow

This is the default post-login destination. From here users can jump to Search, Notifications, the Recycle Bin, Settings, or (for admins) the Admin console via the sidebar, or open a specific file's detail page.
