# R7 — Sharing: User Shares, Groups, Share Links, Email

**Goal:** Every sharing path moves to Rust: per-user file roles, groups and group grants, folder shares, shared-with-me/by-me views, share links (tokens, passwords, OTP, view/download limits, upload-request links, folder links, ZIP), their public routes, and outgoing email.

**Depends on:** R6 **Unlocks:** R8, R11

## 1. Endpoint inventory

| TS source | Rust |
|-----------|------|
| `actions/roles.ts` `grantFileRole`, `revokeFileRole`, `getFilePermissions`, `leaveShare` | `GET/POST/DELETE /api/v1/files/:id/permissions[/:userId]`, `POST /api/v1/files/:id/leave` (`setSystemRole` → R8) |
| `actions/groups.ts` (11 actions) | `GET/POST /api/v1/groups`, `GET/PATCH/DELETE /api/v1/groups/:id`, `POST/DELETE /api/v1/groups/:id/members[/:userId]`, `PUT /api/v1/groups/:id/members/:userId/manager`, `GET/POST/DELETE /api/v1/files/:id/group-permissions[/:groupId]` |
| `actions/folders.ts` `listFolderShares`, `shareFolder`, `revokeFolderShare` | `GET/POST/DELETE /api/v1/folders/:id/shares[/:userId]` |
| `lib/shares.ts` `listSharedWithMe`, `listSharedByMe`, `listFoldersSharedWithMe` | `GET /api/v1/shares/with-me`, `GET /api/v1/shares/by-me`, `GET /api/v1/shares/folders-with-me` |
| `actions/share-links.ts` (11 actions) | `GET /api/v1/files/:id/share-links`, `GET /api/v1/share-links/:id/activity`, `POST /api/v1/share-links`, `POST /api/v1/share-links/email`, `POST /api/v1/share-links/:id/resend`, `PATCH /api/v1/share-links/:id`, `POST /api/v1/share-links/:id/regenerate`, `DELETE /api/v1/share-links/:id`, `POST /api/s/:token/open` (password/OTP → grant cookie), `POST /api/s/:token/otp`, `GET /api/v1/share-links/email-enabled` |
| `lib/share-links.ts`, `lib/share-folders.ts` | `core::shares::links`, `core::shares::folder_links` |
| `GET /api/s/:token` | `shares::content` (file bytes or folder listing, gates, view/download counters, access log) |
| `GET /api/s/:token/zip` | `shares::zip` (streamed ZIP of a folder link, `MAX_ZIP_FILES`) |
| `POST /api/s/:token/upload` | already ported in R4.4 |
| `lib/email.ts` `sendEmail`, `shareLinkEmail`, `shareOtpEmail` | `core::email` (lettre SMTP or Resend; the same HTML/text templates ported as `askama` templates) |
| `lib/zip-stream.ts`, `lib/zip-names.ts` | `core::zip::stream_objects` (`async_zip` stored entries → `Body`), `core::zip::ZipNamer` |

**Pages stay on Next.js:** `app/s/[token]/*` renders the landing UI. Its data comes from a new `GET /api/v1/public/share/:token` (state, gate requirements, listing) instead of `lib/share-links#resolveShareLink`.

## 2. Compatibility (README §5)

- **Tokens:** new links store `token = hex(SHA-256(b64url(HMAC(secret, "share-token:<nonce>"))))` and `tokenNonce`; lookup hashes the URL token, and falls back to a plain-text match for legacy links (`linkUrlToken`).
- **Passwords:** scrypt `scrypt:<salt>:<hash>` (R4.2 helper).
- **Grant cookie** `ac_share_<linkId>`, 12 h, `HttpOnly; SameSite=Lax; Path=/`, `Secure` only when every app origin is HTTPS (same rule as `useSecureCookies`).
- **OTP:** `share:otp:<linkId>` + `:tries`, 6 digits from a CSPRNG (`rand::rngs::OsRng`), TTL 600 s, 5 tries, then locked.
- **Access log dedupe** `share:seen:<linkId>:<event>:<coarseIp>:<hash(detail)>` (10 min) and open-notification throttle `share:notify:<linkId>` (15 min), with the same coarse IP / user-agent rules (`coarseIp`, `coarseUserAgent`).
- **View/download limits:** consumed atomically (`UPDATE … SET views = views + 1 WHERE views < maxViews RETURNING`). TS uses an equivalent conditional update; same semantics.

## 3. Steps (agent actions)

### R7.1 — User shares & shared views
- File roles (EDITOR/VIEWER/ADMIN tiers, expiring grants + notify, phase 14.2), leave share, shared-with-me/by-me/folders.
- **Accept:** granting EDITOR to a GUEST-role user yields effective VIEWER (R3 rule); an expired grant disappears from shared-with-me without a cron run (filtered by `expiresAt` in SQL).

### R7.2 — Groups
- Group CRUD, members, managers, group file grants; perm epoch bumps.
- **Accept:** a group manager can add members but not delete the group; removing a member revokes that member's group-derived access on the next request.

### R7.3 — Folder shares
- Share/revoke/list on folders with inherited cascade (R3.2).
- **Accept:** a share on `/a` grants access to a file in `/a/b/c`; revoking it removes access.

### R7.4 — Share links core
- Token mint/resolve, CRUD, regenerate (invalidates grants because the token changes), passwords, OTP, limits, activity log, link kinds (file, folder, upload request).
- **Accept:** a link created by **TS** resolves in Rust (and the other way round); a grant cookie set by TS is accepted by Rust; regenerating invalidates the old URL and the old grant.

### R7.5 — Public share routes
- `GET /api/s/:token`, `/zip`, `POST /api/s/:token/open`, `/otp`, `GET /api/v1/public/share/:token`.
- **Accept:** a 500-file folder ZIP streams without buffering (RSS < 100 MiB) and includes only servable files (scan gate); OTP lockout after 5 wrong codes; the token-route throttle applies.

### R7.6 — Email
- `core::email` with SMTP (lettre, rustls, `smtp://` STARTTLS / `smtps://` implicit TLS) and Resend (HTTP), templates ported verbatim; disabled cleanly when `email_enabled` is false (`share-links/email-enabled` → `false`).
- **Accept:** against a local SMTP sink (mailpit in `docker-compose.test.yml`), share and OTP emails render the same subject and links as TS.

## 4. Risks & ceilings

- **`actions/share-links.ts` (729 lines) plus `lib/share-links.ts` (412 lines) is the riskiest business logic.** Port it with the TS files as the spec, and keep R7.4's cross-stack token test permanently.
- **Email deliverability** is unchanged (same sender and transport). Nothing new is introduced.
