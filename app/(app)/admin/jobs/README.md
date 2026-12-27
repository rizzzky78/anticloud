---
page: Background Jobs Console
route: /admin/jobs
root: ../../../../README.md
related:
  - ../users/README.md
  - ../audit/README.md
  - ../recycle-bin/README.md
---

# Background Jobs Console

**Route / access:** `/admin/jobs`, reached via "Jobs" in the sidebar's Admin section. Restricted strictly to `SUPERADMIN`; anyone else gets a not-found page.
**Part of:** [Project root README](../../../../README.md)

## Purpose

Gives a superadmin visibility into the background job queue (bulk downloads, compression, thumbnails, virus scans, Google Drive sync) and its health.

## What the user sees

A page titled "Background Jobs Console" with summary cards (queue depth and cache hit rate, running jobs, dead letter queue) and a search box, above a tabbed table (All / Pending / Running / Completed / Failed / DLQ) listing jobs with type, status, attempt count, and timestamps. Clicking a job opens a side sheet with its full payload, result, and error detail.

## What the user can do

Filter jobs by status tab, search, run a failed or dead-lettered job again with "Retry", and inspect a specific job's full detail (including any error message) in a slide-out panel.

## States & feedback

A dedicated count and the DLQ tab show jobs that used up their attempts. A job that was running when the worker stopped uses up one attempt and is started again. Expiry and cleanup run on a schedule inside the worker, not as jobs in this list.

## Flow

Reached from the Admin section of the sidebar, alongside [Users & Roles](../users/README.md), [Audit](../audit/README.md), and [Recycle Bin](../recycle-bin/README.md).
