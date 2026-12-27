---
page: Security Audit Logs
route: /admin/audit
root: ../../../../README.md
related:
  - ../users/README.md
  - ../jobs/README.md
  - ../recycle-bin/README.md
---

# Security Audit Logs

**Route / access:** `/admin/audit`, reached via "Audit" in the sidebar's Admin section. Restricted strictly to `SUPERADMIN`; anyone else (including regular admins) gets a not-found page.
**Part of:** [Project root README](../../../../README.md)

## Purpose

Lets a superadmin review the append-only audit trail — who did what, to which file, when, and from which IP.

## What the user sees

A page titled "Security Audit Logs" with filters (actor, target ID, action type, start and end date) above a table of log entries showing the actor, action, target, timestamp, and IP address. Clicking a row (or an info icon) opens a dialog with the full entry detail, including raw metadata.

## What the user can do

Filter by actor, target, action type or date, load more entries at the end of the list, and open any entry to inspect its full metadata in a dialog.

## States & feedback

A line under the table says how many of the matching entries are shown; there's no edit or delete path exposed, consistent with the log being append-only.

## Flow

Reached from the Admin section of the sidebar, alongside [Users & Roles](../users/README.md), [Jobs](../jobs/README.md), and [Recycle Bin](../recycle-bin/README.md).
