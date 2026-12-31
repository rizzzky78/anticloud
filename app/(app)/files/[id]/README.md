---
page: File Detail
route: /files/[id]
root: ../../../../README.md
related:
  - ../README.md
---

# File Detail

**Route / access:** `/files/[id]`, reached by clicking a file from [Files](../README.md) or [Search](../../search/README.md) results, or from a notification.
**Part of:** [Project root README](../../../../README.md)

## Purpose

A dedicated workspace for a single file — preview it, edit its metadata, manage sharing and access, and see its version/derivative history.

## What the user sees

A header with a back button, the file icon, name, and quick actions menu. Depending on file type, an inline preview is shown: image viewer, video or audio player, PDF, Markdown, text and code, spreadsheets, Word documents and presentations. ZIP, TAR and GZIP archives open after the user agrees to load them into the tab: they are unpacked in the browser, and single files, folders or a selection can be downloaded from them. Four tabs follow:

- **Overview**: file info (owner, size, dates, visibility, integrity check), tags, @mentions, settings, and related files when the file has a compressed copy or is one.
- **Notes**: the note of the file, with its history.
- **Sharing**: people and groups with access, public links and links sent by email.
- **Versions**: earlier contents of the file, each to preview, download or restore.

## What the user can do

- Rename the file, move it to another folder, or change its visibility (public/private, guest access, read-only, mention-restricted).
- Upload a new version, which replaces the content and keeps the old one under Versions; restore an earlier version.
- Compress the file into a new derived version, or promote a derivative to become the canonical file.
- Add/remove tags and @mention other users.
- Write and edit notes, and view prior note revisions.
- Share with people or groups, and create, change, revoke or email public links.
- Soft-delete the file (moves it to the Recycle Bin) or recover it if already deleted.
- Download the file.

## States & feedback

- Mutating actions are disabled if the file is read-only (unless the viewer is a superadmin).
- A banner or badge indicates a soft-deleted file, with an option to recover it.
- Compression and other long-running actions run as background jobs tracked in a jobs context, with toast feedback.
- Access is permission-gated: users without sufficient rights are shown a "not found" rather than a permission error, to avoid leaking file existence.

## Flow

Arrived at from [Files](../README.md), [Search](../../search/README.md), or a notification link. Navigating back returns to the file list.
