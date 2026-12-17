# R2 — Identity Bridge & Edge Security

**Goal:** Rust can tell **who** is calling (Better-Auth session), **from where** (trusted client IP) and **whether the request is allowed in at all** (CSRF origin check, app-only content gate, token-route throttle, security headers). It does this without implementing authentication (D1). The Caddy gateway config is written here and activated at cutover.

**Depends on:** R1 **Unlocks:** R3

## 1. Session verification (`core::session`)

```
cookie: better-auth.session_token | __Secure-better-auth.session_token
   └─ percent-decode → "<token>.<sig>"   (split at the LAST '.')
        ├─ sig == base64(HMAC-SHA256(token, BETTER_AUTH_SECRET))   constant-time (subtle)
        └─ GET session:<token>  →  { session: {id, userId, expiresAt, …}, user: {id, name, email, username, image, role, disabledAt, twoFactorEnabled, …} }
             ├─ expiresAt > now
             └─ user.disabledAt is null          → AuthUser
```

- This mirrors `lib/auth-context.ts#getCurrentUser` exactly: cookie cache bypassed (the `session_data` cookie is ignored), Redis secondary storage is the source, and disabled users are rejected even with a live session.
- `AuthUser { id, role: Role, name, email, username, image, session_id }`. Rust **never writes** `session:*`.
- **Sliding expiry stays with Better-Auth.** Rust reads don't extend sessions. Next.js still calls `auth.api.getSession` in the `(app)` layout on every page render (R12), which refreshes per `updateAge`. That matches today's behaviour.
- axum extractors: `AuthUser` (rejects with `UNAUTHORIZED`), `MaybeUser` (guests on `/api/files/p/*`, `/api/s/*`, the public browser), and `RequireRole<const MIN: Role>` for admin routes.

## 2. Internal auth bridge (Next.js side, kept by D1)

Three operations need Better-Auth internals that Rust must not re-implement. They live in **Next.js**:

| Route (Next.js) | Body | Does | Used by (Rust) |
|-----------------|------|------|----------------|
| `POST /api/internal/auth/hash-password` | `{ password }` | `ctx.password.hash` (Better-Auth scrypt format) → `{ hash }` | admin create user, reset password (R8) |
| `POST /api/internal/auth/refresh-sessions` | `{ userId }` | `refreshUserSessions` (re-snapshots the user into every `session:<token>`) | role change, profile/avatar change, quota-irrelevant user edits (R5, R8) |
| `POST /api/internal/auth/revoke-sessions` | `{ userId }` | `revokeAllUserSessions` | disable user, delete user, sign out everywhere (R8) |

- Protection: `Authorization: Bearer <INTERNAL_API_SECRET>` checked with `hasBearerSecret` (constant-time). Caddy answers 404 for `/api/internal/*` from outside, and `proxy.ts` refuses `/api/internal/*` when the bearer is missing (defence in depth).
- Rust client: `core::auth_bridge` (`reqwest`, 5 s timeout, 2 retries on connect errors only). New var **`WEB_INTERNAL_URL`** (default `http://anticloud-production:3000`).
- A bridge failure fails the calling request (`INTERNAL`). It is never silently skipped: a role change that cannot refresh sessions would leave stale authorization.

## 3. Edge: Caddy gateway (`docker/caddy/Caddyfile`)

```caddyfile
{
	servers {
		# cloudflared and the docker bridge are the only legitimate forwarders
		trusted_proxies static private_ranges
		client_ip_headers X-Forwarded-For
	}
}

:3070 {
	request_header -X-Client-IP
	request_header X-Client-IP {client_ip}

	@internal path /api/internal/*
	respond @internal 404

	@rust {
		path /api/*
		not path /api/auth/*
	}
	handle @rust {
		reverse_proxy anticloud-api:8080 {
			flush_interval -1          # SSE + streamed downloads/ZIPs
			transport http {
				read_timeout 0           # long uploads / downloads
				write_timeout 0
			}
		}
	}
	handle {
		reverse_proxy anticloud-production:3000 {
			flush_interval -1          # streamed RSC
		}
	}
}
```

- No request body limit at Caddy. Rust enforces per-route limits (uploads stream, JSON is capped at 1 MiB).
- `X-Client-IP` is **always overwritten** by Caddy. This replaces `lib/client-ip.ts#resolveClientIp`, whose "last XFF hop" rule breaks once a second hop (Caddy) exists.
- The compose service `anticloud-gateway` (image `caddy:2-alpine`) sits under the `rust` profile until R13.

## 4. Rust edge middleware (`api::middleware`)

Order (outermost first): request-id → trace → catch-panic → security headers → metrics counter → client IP → CSRF → app-only content gate → token-route throttle → route.

| Layer | Behaviour | Ported from |
|-------|-----------|-------------|
| Security headers | `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, the same `Permissions-Policy`, HSTS, `X-Frame-Options: SAMEORIGIN`; COOP `same-origin` only when `X-Forwarded-Proto: https`. JSON responses default to `Cache-Control: no-store` | `next.config.ts` headers |
| Metrics | `INCR metrics:http_requests_total` (fire-and-forget); 5xx → `metrics:http_errors_total` | `proxy.ts`, `instrumentation.ts#onRequestError` |
| Client IP | `ClientIp` extractor = `X-Client-IP` header, or `"unknown"`. Trusted because the API is reachable only from Caddy and Next.js (README §2) | `lib/client-ip.ts` |
| CSRF | `POST/PUT/PATCH/DELETE` need an `Origin` in `app_origins`, otherwise `403 {code:"FORBIDDEN"}`. **Exempt:** requests carrying a valid `X-Internal-Secret` (Next.js server actions are already origin-checked by Next) | `proxy.ts` + `lib/request-origin.ts#crossOriginRejection` |
| App-only content | For `GET/HEAD` on `/api/files` and `/api/files/*` (except `/api/files/p/*`) and on `/api/jobs/*`: allowed only if `Sec-Fetch-Site: same-origin`, or if Sec-Fetch is absent and the Referer origin is in `app_origins`. A refused document navigation to `/api/files/:id` gets a 303 to `/view/:id`; anything else gets 403 with `Cache-Control: no-store`. Allowed responses carry `Cross-Origin-Resource-Policy: same-origin` | `proxy.ts#isFromAppPage/isDocumentNavigation` |
| Token-route throttle | `/api/s/*` and `/api/files/p/*`: `checkRateLimit("token-route:<ip>", 120, 60)`, **fails open** on Redis error, 429 + `Retry-After` | `proxy.ts` |

## 5. Rate limiter (`core::rate_limit`)

A byte-compatible port of `lib/rate-limit.ts`: sliding-window sorted sets with member `"<ms>:<uuid>"`, `MULTI` of `ZREMRANGEBYSCORE / ZADD / ZCARD / PEXPIRE`, and the same keys and limits (`UPLOAD_RATE_LIMIT` 300/60 s, `REPLACE_RATE_LIMIT` 20/60 s, `TOKEN_ROUTE_RATE_LIMIT` 120/60 s). Better-Auth's own `signin:*` / `2fa:*` throttles stay in Next.js and share the namespace.

## 6. Steps (agent actions)

### R2.1 — Session verification
- `core::session` + extractors per §1.
- **Accept:** a unit test signs a token with a known secret using the same algorithm as better-call's `makeSignature`, stores a fixture `{session,user}` JSON (captured from a real Better-Auth session, secrets redacted) in Redis, and checks: valid → `AuthUser`; bad signature / expired / disabled / missing key → `UNAUTHORIZED`; both cookie names accepted; a percent-encoded cookie decodes.

### R2.2 — Internal auth bridge (Next.js)
- `app/api/internal/auth/hash-password/route.ts`, `refresh-sessions/route.ts`, `revoke-sessions/route.ts` (each validated with Zod, bearer-checked, returning `{code,message}` on error). `proxy.ts` refuses `/api/internal/*` without the bearer. `INTERNAL_API_SECRET` and `WEB_INTERNAL_URL` are added to `lib/env.ts`.
- `core::auth_bridge` client in Rust.
- **Accept:** a call without the bearer → 401; a hash from the bridge verifies through a Better-Auth sign-in; `revoke-sessions` empties `session:active-sessions-<userId>` and every listed token.

### R2.3 — Edge middleware
- §4 layers + `core::rate_limit` (§5).
- **Accept:** tests cover a cross-origin POST → 403; the same POST with `X-Internal-Secret` → passes; `Sec-Fetch-Site: none` on `/api/files/x` with `Accept: text/html` → 303 `/view/x`; a token route over 120 req/min → 429; Redis down on a token route → request still served.

### R2.4 — Caddy gateway
- `docker/caddy/Caddyfile` per §3; compose service `anticloud-gateway` (profile `rust`, `ports: "${APP_PORT:-3070}:3070"` only under the profile, `depends_on` api and web).
- **Accept:** under the profile, `curl -H 'X-Client-IP: 1.2.3.4'` reaches the API with the real peer address instead; `/api/internal/auth/hash-password` from outside → 404; `/api/auth/get-session` reaches Next.js; an SSE response is delivered unbuffered.

## 7. Risks & ceilings

- **Better-Auth upgrades** could change the cookie or secondary-storage format. Pin `better-auth` to its current minor version, and keep the R2.1 fixture test as the canary: re-capture the fixture on every Better-Auth bump.
- **Role freshness** depends on the bridge refresh. If the bridge is down, role changes fail loudly instead of leaving stale sessions (§2).
- **`trusted_proxies private_ranges`** trusts any private-network forwarder. The ceiling is a hostile container on the same docker network. Narrow it to cloudflared's address if that changes.
