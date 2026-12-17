# R6 — Collaboration: Tags, Mentions, Notes, Notifications, Search, Audit

**Goal:** The metadata-intelligence pillar moves to Rust: tags + autocomplete, mentions, notes with history, notifications (persisted + real-time SSE), full-text search with filters and caching, and the audit log (write path used by every service, read path for the admin console).

**Depends on:** R5 **Unlocks:** R7

## 1. Endpoint inventory

| TS source | Rust |
|-----------|------|
| `actions/tags.ts` `addTag`, `removeTag`; `lib/tags.ts` `suggestTags`, `bustTagSuggestions`; `GET /api/tags/autocomplete` | `POST /api/v1/files/:id/tags`, `DELETE /api/v1/files/:id/tags/:tag`, `GET /api/tags/autocomplete` (same path and query; cache `tags:suggest:<epoch>:<userId>:<limit>:<prefix>`) |
| `actions/mentions.ts` `addMention`, `removeMention` | `POST /api/v1/files/:id/mentions`, `DELETE /api/v1/files/:id/mentions/:userId` (mention-gate + notify + perm epoch) |
| `actions/notes.ts` `getCurrentNote`, `saveNote`, `getNoteHistory` | `GET /api/v1/files/:id/note`, `PUT /api/v1/files/:id/note` (optimistic concurrency exactly as TS), `GET /api/v1/files/:id/note/history` |
| `actions/notifications.ts` `getNotifications`, `markAsRead`, `markAllRead`, `getUnreadCount` | `GET /api/v1/notifications?cursor=`, `POST /api/v1/notifications/:id/read`, `POST /api/v1/notifications/read-all`, `GET /api/v1/notifications/unread-count` |
| `lib/notify.ts` `notify`, `notifyFileOwner` | `core::notify` (row insert + `PUBLISH notify:<userId>` with an identical JSON payload) |
| `GET /api/notifications/stream` + `lib/realtime.ts` | `GET /api/notifications/stream` (axum `Sse`) |
| `lib/search.ts` `parseSearchFilters`, `updateSearchVector`, `currentSearchEpoch`, `invalidateUserSearchCache`, `searchFiles`; `actions/search.ts` | `core::search`; `GET /api/v1/search` (also served via `GET /api/files?view=search`, R5.1) |
| `lib/audit.ts` `recordAudit`; `actions/audit.ts` `getAuditLogs` | `core::audit::record` (every service); `GET /api/v1/admin/audit` (ADMIN+, filters, keyset paging) |

## 2. Real-time notifications (SSE)

```
PUBLISH notify:<userId> ──► one dedicated PSUBSCRIBE notify:* connection per API process
                              └─► DashMap<userId, broadcast::Sender<Arc<str>>>  (created on first subscriber, removed on last drop)
                                     └─► each SSE stream: broadcast::Receiver → Event::default().event("notification").data(payload)
```

- Same wire protocol as today: first frame `retry: 5000`, `event: ready`, `data: {}`; `: ping` comment every 25 s (`Sse::keep_alive`); `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.
- Per-user stream throttle `sse:<userId>` 30/60 s → 429 + `Retry-After` (same key).
- A lagging receiver (`RecvError::Lagged`) skips missed events. The client re-syncs the unread count on reconnect, which is the same contract as today.
- The subscriber task reconnects with backoff (1 s → 30 s) when Redis drops. Open streams stay open and receive again after reconnect.
- The route is excluded from the 30 s `TimeoutLayer`. Caddy has `flush_interval -1` (R2).

## 3. Search

- Port `searchFiles` as a `QueryBuilder`: `websearch_to_tsquery`/`plainto_tsquery` (whichever TS uses) on `"searchVector"`, `ts_rank`, accessible-files predicate (R3.4), filters (`tags`, `uploaderId`, `mimeType`, `start`, `end`), keyset on `(rank, createdAt, id)`.
- `updateSearchVector` is called by the services at the same points (create, rename, tag change, note save). It uses the same weights and text sources.
- Cache: per-user results under `search:` keyed by `currentSearchEpoch` + SHA-256 of normalised filters, same TTL; `invalidate_user_search_cache` bumps the epoch.

## 4. Steps (agent actions)

### R6.1 — Audit write path
- `core::audit::record(AuditEntry)`: inserted outside the caller's transaction (a failure is logged and never fails the request, as in TS), IP from `ClientIp`, metadata minimised per phase 11.4 rules.
- **Accept:** each `recordAudit` call site in `lib/*` and `actions/*` (except the auth-side ones in `lib/auth.ts`) maps to a Rust call site, checked against a generated list (`grep -rn recordAudit` output attached to the step's PR description).

### R6.2 — Notify + SSE
- `core::notify` and the SSE route per §2.
- **Accept:** a notification published by the **TS** `notify()` is delivered to a Rust SSE client, and the other way round (payload compatibility); 1 000 concurrent streams on one process use a single Redis subscriber connection; killing Redis for 10 s and restoring it resumes delivery without client reconnects.

### R6.3 — Notifications CRUD
- Endpoints per §1.
- **Accept:** cursor pagination matches TS for 3 pages; `read-all` affects only the caller's rows.

### R6.4 — Tags & mentions
- Tag normalisation and frequency ported from phase 6; autocomplete with the epoch cache; mention gate (`setMentionRestricted` semantics) and notifications.
- **Accept:** autocomplete returns the same ordered suggestions as TS for a seeded tag set; adding a mention to a mention-restricted file by a non-manager → `403`.

### R6.5 — Notes
- Current note, save with version check (conflict → `409`), history.
- **Accept:** two concurrent saves from the same base version → exactly one succeeds and the other gets `CONFLICT`.

### R6.6 — Search
- §3.
- **Accept:** for 20 recorded queries over a seeded corpus, Rust returns the same id order as TS; a user never sees a file R3's resolver denies (the property test from R3.4 extended with a search query).

### R6.7 — Audit read path
- `GET /api/v1/admin/audit` with the TS filters and paging.
- **Accept:** identical page contents to `getAuditLogs` for a seeded log.

## 5. Risks & ceilings

- **SSE per-process fan-out** caps at one process's connection limit. With several API replicas, each process subscribes once, which is the same model as today. `ulimit -n` is set in compose (R14).
- **Search vector drift:** if a call site to `update_search_vector` is missed, search goes stale silently. R6.6's corpus test includes rename, tag and note edits.
