# MetaBulk — Build Plan

**Decisions (confirmed):** Docker Compose deployment · Fastify · SSE for live updates · media on local VPS disk.
A separate `packages/shared` was dropped: the two apps share only a few types, kept in `apps/web/src/types.ts`.

Self-hosted WhatsApp bulk messaging + shared inbox on Meta's WhatsApp Business Cloud API.

## Monorepo layout

```
apps/
  server/        Node.js + TypeScript API, webhook, workers (Prisma, BullMQ)
  web/           React + Vite + TypeScript SPA (inbox, campaigns, contacts, settings)
deploy/
  nginx/         Nginx site config (reverse proxy, SSE, webhook)
Dockerfile, docker-compose.yml
docs/
```

## Data model (Prisma / PostgreSQL)

| Table | Purpose |
|---|---|
| `User` | email, argon2 password hash, role (ADMIN/AGENT), active |
| `Session` | server-side sessions (id, userId, expiresAt, csrfSecret) |
| `AppSetting` | singleton: WABA ID, encrypted access token, encrypted app secret, verify token, Graph API version |
| `PhoneNumber` | phone_number_id (unique), display number, verified name, quality rating, messaging tier → throttle rate, active |
| `Contact` | E.164 `phone` (unique), name, custom fields (JSON), opt-in status (OPTED_IN/OPTED_OUT/UNKNOWN), opt-in source, opted-out at |
| `Tag` / `ContactTag` | many-to-many tagging |
| `Template` | synced from Meta: name, language, category, status, components JSON, WABA id |
| `Conversation` | unique (contactId, phoneNumberId); lastInboundAt (24 h window), unreadCount, assignedToId, lastMessageAt |
| `Message` | conversationId, phoneNumberId, direction IN/OUT, wamid (unique → idempotency), type, body, media fields, template info, status (queued/sent/delivered/read/failed), error, campaignId? |
| `MessageStatusEvent` | raw status history (wamid + status + timestamp unique) |
| `Media` | stored file path, mime, size, Meta media id |
| `Campaign` | name, phoneNumberId, templateId, audience (tag ids / all opted-in), variable mapping JSON, scheduledAt, state, counters |
| `CampaignRecipient` | campaignId + contactId (unique), messageId, state, attempts, last error |
| `WebhookEvent` | raw payload log (for debugging / replay), processed flag |
| `AuditLog` | who changed settings, started campaigns, etc. |

## Security

- Passwords: argon2id. Sessions: random 256-bit id in `HttpOnly; Secure; SameSite=Lax` cookie, stored server-side, rotated on login.
- CSRF: double-submit token (per-session secret, header `X-CSRF-Token`) on all state-changing requests; webhook route exempt (it uses signature validation instead).
- Rate limits (Redis-backed): login (per IP + per email), API globally per session; account lockout after repeated failures.
- Secrets at rest: AES-256-GCM with `ENCRYPTION_KEY` from `.env` (access token, app secret). Token is never serialized to the browser — settings API returns only "set / last 4 chars".
- Helmet-style security headers, strict CORS (same origin), input validation with zod, admin-only routes for settings/users/numbers.
- Webhook: `X-Hub-Signature-256` HMAC-SHA256 over the **raw body** with the app secret, constant-time compare; reject otherwise.

## Webhook flow

1. `GET /webhook` → check `hub.mode=subscribe` + `hub.verify_token` → echo `hub.challenge`.
2. `POST /webhook` → verify signature → persist raw `WebhookEvent` → respond 200 fast → enqueue processing job.
3. Worker: for each `messages[]` → upsert Contact (UNKNOWN opt-in unless set), upsert Conversation by (contact, `metadata.phone_number_id`), insert Message by `wamid` (ON CONFLICT DO NOTHING), download media to disk, bump unread + `lastInboundAt`, detect STOP keywords → opt-out; for each `statuses[]` → insert status event idempotently, advance Message status monotonically (sent < delivered < read; failed terminal), update campaign counters.
4. Publish event on Redis pub/sub → API nodes push to browsers (SSE/WebSocket).

## Inbox

- Left: conversation list (filter by number, assigned to me / unassigned / all, unread badges, search).
- Right: chat thread with bubbles, ticks for status, media previews, 24 h window indicator.
- Composer: text + attachments (image/document/audio) when window open; otherwise template picker with variable form.
- Reply always sent via the conversation's `phoneNumberId` (server enforces; client can't choose).
- Assignment dropdown; agents see all (or only assigned — configurable later).

## Campaigns

- Wizard: sender number → approved template → audience (tags / all) filtered to OPTED_IN → variable mapping (contact field or static text) → preview → cost estimate (recipients × per-category rate from configurable price table by country code) → schedule/send now.
- BullMQ: one queue per phone_number_id with limiter matching tier (configurable msgs/sec, default ~ 20/s safe for Cloud API, plus per-day tier cap); retries with exponential backoff on 429/5xx/transient Meta codes (130429, 131016, etc.), no retry on permanent errors (131026 undeliverable, 132xxx template errors).
- Live stats via webhook statuses → counters → SSE push.

## Build order

1. **Phase 1** – monorepo scaffold, Prisma schema + migration, auth (login, sessions, CSRF, rate limits), seed admin, settings + phone numbers (encrypted token), webhook (verify + signature + idempotent store), inbox (list, thread, send text/media/template, live updates, assign, unread).
2. **Phase 2** – contacts (CSV import, dedupe, tags, opt-in), template sync + preview, campaigns (wizard, queue/throttle/retry, cost estimate, live stats).
3. **Phase 3** – deployment: Docker/PM2, Nginx, Let's Encrypt, README with VPS steps and Meta webhook registration.
