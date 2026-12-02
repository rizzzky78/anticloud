# Phase 24 — Google Drive Integration (optional)

**Goal:** When the maintainer configures Google OAuth, users who consent can mirror their own files to their Google Drive, share the copy privately or by public link, and every later change to a linked file cascades to Drive.

**Depends on:** Phase 9 (jobs), 13 (versions), 16 (folders), 19 (account security). **Unlocks:** —

## Steps (agent actions)

### 24.1 — Config, schema & consent
- `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` (optional, both or neither) → `googleDriveEnabled`.
- Better-Auth `google` provider (scope `drive.file`, offline, sign-up disabled), `encryptOAuthTokens`, linking with different emails; `/sign-in/social` blocked (link-only, no 2FA bypass).
- `DriveLink` model + `DriveSharing`, `DriveSyncStatus` enums; `JobType.DRIVE_SYNC`. User runs `bunx prisma migrate dev` / `generate`.

### 24.2 — Drive client & worker
- `lib/google-drive.ts` on the official `@googleapis/drive` SDK: upload streamed from MinIO, folder tree mirrored under `Anticloud/`, idempotent `syncFile()` (create / new revision when `objectKey` changed / name / parent / trash / sharing; recreates copies removed on Drive), `deleteDriveFile()`.
- `worker.ts` handles `DRIVE_SYNC` (`op: sync | delete`); auth problems recorded without retry, transient errors use job backoff.
- **Accept:** linking a file creates it in `Anticloud/<folder path>` in the user's Drive.

### 24.3 — Cascades
- Rename, move, folder rename/move/delete, soft delete (single, bulk, folder, TTL expiry), restore/recover, replace, version restore, promote derivative → `queueDriveSync*`; hard delete / purge → `queueDriveDelete` before the row is removed. Setting an access password forces a public copy private.
- **Accept:** each action is reflected on the Drive copy within one worker cycle.

### 24.4 — Actions & UI
- `actions/google-drive.ts`: status, disconnect (optional copy removal + token revoke + unlink), retry, per-file state, link, sharing, unlink.
- Settings card `components/google-drive-settings.tsx`; file detail panel `components/file-drive-panel.tsx`.
- **Accept:** connect → link file → toggle public → open link anonymously; unlink removes the copy when chosen.

### 24.5 — Documentation
- `.env.example`, README, SETUP (Google Cloud setup, redirect URIs).

## Deliverables
Env + auth config, `DriveLink` schema, `lib/google-drive.ts`, `lib/google-drive-scope.ts`, worker case, cascade hooks, `actions/google-drive.ts`, settings card, file panel, docs.
