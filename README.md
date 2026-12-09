# MetaBulk

A self-hosted WhatsApp **shared inbox and bulk messaging** app built on Meta's official **WhatsApp Business Cloud API**. It supports multiple phone numbers on one WhatsApp Business Account (WABA).

- **Inbox:** a chat UI like WhatsApp Web, with live updates (SSE). You can filter by sender number, see unread counts, assign chats to agents, and send text, images, documents and audio. Replies always go from the number the customer wrote to. The composer enforces the 24-hour window and forces a template once it closes.
- **Campaigns:** pick a sender number, an approved template and an audience (tags). Map template variables to contact fields, then send now or schedule. Each number has its own throttled queue matched to its tier. Errors are retried, you get a cost estimate first, and live sent/delivered/read/failed stats come from webhook statuses.
- **Contacts:** CSV or Excel (.xlsx) import with E.164 dedupe, tags, custom fields, and opt-in status with its source. A STOP / UNSUBSCRIBE reply opts the contact out automatically. Meta error 131050 ("user stopped marketing") does the same.
- **Templates:** sync from the Graph API, view category and status, and preview with variables.
- **Webhook:** the `GET` verify handshake, `X-Hub-Signature-256` validation over the raw body, and duplicate-safe storage of messages and statuses.
- **Security:** argon2id passwords, server-side sessions in HttpOnly cookies, CSRF tokens, Redis-backed rate limits, account lockout and audit logs. The Meta token and app secret are encrypted at rest (AES-256-GCM) and never sent to the browser.

```
 Browser ──HTTPS──▶ Nginx (host, Let's Encrypt) ──▶ api (Fastify, :3000) ──▶ PostgreSQL
                                     ▲                 │   ▲                 Redis (BullMQ + pub/sub)
 Meta Cloud API ──POST /webhook──────┘                 │   │ SSE events
        ▲                                              ▼   │
        └──────────── Graph API (send, media) ◀── worker (webhook processing, media download,
                                                          campaign scheduler, per-number send queues)
```

## Repository layout

```
apps/server/          Fastify API + worker (TypeScript, Prisma, BullMQ)
  prisma/             schema.prisma, migrations/, seed.ts
  src/routes/         auth, users, settings, numbers, templates, contacts, campaigns, conversations, media, events (SSE), webhook
  src/services/       inbound (webhook processing), outbound (send), campaigns, media, messages, optout
  src/workers/        campaign scheduler + per-number send workers
  test/               unit tests (node:test)
apps/web/             React + Vite SPA
deploy/nginx/         Nginx site config
Dockerfile            one image for api, worker and migrations
docker-compose.yml    postgres, redis, migrate, api, worker
.env.example          all configuration
```

---

## 1. Deploy on a Hostinger VPS (Ubuntu 22.04/24.04)

You need a VPS with root SSH access and a domain or subdomain you control, e.g. `wa.example.com`. 2 GB RAM is enough for a small team.

### 1.1 Point DNS at the VPS

In your DNS provider (or hPanel → Domains → DNS), create an **A record**: `wa` → your VPS IPv4. Add an AAAA record too if you use IPv6. Wait until `ping wa.example.com` resolves to the VPS.

### 1.2 Prepare the server

```bash
ssh root@YOUR_VPS_IP

apt update && apt upgrade -y
apt install -y git nginx certbot python3-certbot-nginx ufw

# Firewall: SSH + HTTP/HTTPS only (the app port 3000 is bound to localhost)
ufw allow OpenSSH
ufw allow 'Nginx Full'
ufw --force enable

# Docker Engine + compose plugin (official convenience script)
curl -fsSL https://get.docker.com | sh
docker compose version
```

> On Hostinger, also check that the VPS firewall in hPanel allows ports 80 and 443.

### 1.3 Get the code and configure

```bash
cd /opt
git clone https://github.com/ZeroSanan/MetaBulk.git metabulk   # private repo: use a GitHub deploy key or token, or upload with scp
cd /opt/metabulk
cp .env.example .env
nano .env
```

Set at least these:

| Variable | Value |
|---|---|
| `APP_URL` | `https://wa.example.com`: your final HTTPS URL. It enables secure cookies and is shown as the webhook URL in Settings. |
| `POSTGRES_PASSWORD` | output of `openssl rand -hex 24` |
| `ENCRYPTION_KEY` | output of `openssl rand -base64 32`. **Back it up.** Without it the stored Meta token and app secret can't be decrypted, and you'd have to re-enter them. |
| `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` | your first admin login (password ≥ 10 chars, letters + numbers) |
| `TRUST_PROXY` | `1` (behind Nginx) |

The `META_*` variables are optional. You can enter everything in the Settings page later.

```bash
chmod 600 .env
```

### 1.4 Build and start

```bash
docker compose up -d --build        # builds the image, runs migrations, starts api + worker
docker compose ps                   # api should become "healthy"
docker compose exec api npm run db:seed   # creates the admin user from SEED_ADMIN_*
curl -s http://127.0.0.1:3000/healthz     # {"ok":true}
```

Migrations run on every start (`migrate` service → `prisma migrate deploy`), so upgrades apply schema changes automatically.

### 1.5 Nginx and HTTPS (Let's Encrypt)

```bash
cp deploy/nginx/metabulk.conf /etc/nginx/sites-available/metabulk
sed -i 's/wa.example.com/YOUR.DOMAIN/g' /etc/nginx/sites-available/metabulk
ln -s /etc/nginx/sites-available/metabulk /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t && systemctl reload nginx

# Issue the certificate; certbot adds the 443 block and the HTTP→HTTPS redirect
certbot --nginx -d YOUR.DOMAIN --redirect -m you@example.com --agree-tos -n
systemctl status certbot.timer      # auto-renewal is installed by the package
```

Open `https://YOUR.DOMAIN` and log in with the seeded admin. Then **change the password** under your name → My account.

The Nginx config already handles:
- no buffering and a 1 h timeout for the live-updates stream (`/api/events`)
- a 110 MB upload limit (WhatsApp documents can be 100 MB)
- a strict `X-Forwarded-For`, so per-IP rate limits can't be spoofed
- an extra login rate limit

---

## 2. Connect Meta (WhatsApp Business Cloud API)

### 2.1 What you need from Meta

1. **Meta app.** In [developers.facebook.com](https://developers.facebook.com/apps), open your app (type *Business*) with the **WhatsApp** product added and linked to your WABA.
2. **WABA ID and phone number IDs.** Find them under App dashboard → WhatsApp → **API Setup**. Each of your 2 numbers has its own *Phone number ID*.
3. **Permanent token.** In [business.facebook.com](https://business.facebook.com/settings) → Business settings → Users → **System users**:
   - Add a system user with the **Admin** role.
   - **Assign assets:** your app (full control) and your WhatsApp account (full control).
   - **Generate new token** → choose your app → expiration **Never** → permissions `whatsapp_business_messaging` and `whatsapp_business_management`.
4. **App secret.** App dashboard → App settings → **Basic** → App secret (*Show*).
5. **App mode.** Switch the app to **Live** (App dashboard top bar). Webhooks for production numbers are only delivered to live apps.

Your numbers must be registered with the Cloud API (API only, no phone app), which you've already done. If sending fails with "phone number not registered", register it once with your 6-digit two-step PIN:
```bash
curl -X POST "https://graph.facebook.com/v23.0/PHONE_NUMBER_ID/register" \
  -H "Authorization: Bearer TOKEN" -H "Content-Type: application/json" \
  -d '{"messaging_product":"whatsapp","pin":"123456"}'
```

### 2.2 Enter it in MetaBulk

In MetaBulk → **Settings** → *WhatsApp Business API*:

1. Fill in the **WABA ID**, **Permanent token** and **App secret**. Click **Generate** next to *Verify token* (or type your own), then **Save**.
2. Click **Test connection**. It should list your phone numbers.
3. Under *Phone numbers*, click **Sync from Meta**. Both numbers appear with their quality and tier. Give them labels (e.g. "Sales", "Support"), check the **Tier**, and set the **Send rate**.
4. On the **Templates** page, click **Sync from Meta**.

Secrets are stored encrypted. The page only ever shows `••••last4`.

### 2.3 Register the webhook URL in Meta

1. App dashboard → WhatsApp → **Configuration** → *Webhook* → **Edit**.
2. **Callback URL**: `https://YOUR.DOMAIN/webhook`, as shown in MetaBulk Settings.
3. **Verify token**: the exact value from MetaBulk Settings.
4. Click **Verify and save**. Meta calls `GET /webhook`, and MetaBulk answers the challenge if the token matches.
5. Under *Webhook fields*, click **Manage** and **subscribe to `messages`**. That field carries both incoming messages and delivery/read statuses.
6. Back in MetaBulk Settings, click **Subscribe app to WABA**. This calls `POST /{waba-id}/subscribed_apps`, which is required once per WABA or no events arrive. Equivalent curl:
   ```bash
   curl -X POST "https://graph.facebook.com/v23.0/WABA_ID/subscribed_apps" -H "Authorization: Bearer TOKEN"
   ```
7. Send a WhatsApp message to one of your numbers from your phone. It should appear in the Inbox within a second.

Every `POST /webhook` is checked against `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with your app secret) and rejected with 401 if it doesn't match. The raw payload is stored first, the request is acknowledged with 200, and the worker processes it. Duplicate deliveries are ignored, because WhatsApp message IDs and (wamid, status) pairs are unique keys.

---

## 3. Using it

**Inbox**
- Use the number dropdown to filter by sender, and the tabs for All / Mine / Unassigned / Unread. The green/red dot at the bottom-left shows whether live updates are connected.
- The header shows the **24-hour window countdown**. While it's open you can send text and attachments (📎: JPEG/PNG images ≤ 5 MB, audio ≤ 16 MB, documents ≤ 100 MB). Once it closes, the composer only lets you send an approved template (📋).
- **+ New** starts a conversation with any number: pick the sender number and a template.
- The server always sends replies from the conversation's own number. The browser can't choose a different one.

**Contacts**
- **Import contacts (CSV or Excel .xlsx):** the first row (first sheet in Excel) must be a header with a phone column (`phone`, `mobile`, `number`, `whatsapp`…). Optional columns are `name` / `first_name` / `last_name`, `email`, `tags` (comma-separated) and `opt_in` (yes/no). Every other column becomes a custom field you can use in campaign variables. Numbers are normalized to E.164 (set a default country for local-format numbers) and deduplicated. **An import never overrides an opt-out.**
- **Opt-in rules:** campaigns only go to contacts marked **Opted in**. Record the source (e.g. "checkout checkbox 2026-05"). These replies opt a contact out: `STOP`, `UNSUBSCRIBE`, `STOP PROMOTIONS`, `CANCEL`, `END`, `QUIT`, `OPT OUT`, `REMOVE`. A `START` reply opts them back in.

**Campaigns** (New campaign wizard)
1. **Setup:** name, sender number, approved template.
2. **Audience:** tags (any or all), with optional exclusions. Only opted-in contacts are included.
3. **Variables:** map each `{{1}}` / `{{name}}` to a contact field (`first_name`, `fields.city`, …) with a fallback, or to fixed text. A preview renders it for real contacts.
4. **Review:**
   - recipient count
   - **cost estimate** by country and category
   - tier usage for the last 24 h
   - estimated duration
   - **Send a test** to your own phone
   - send now or schedule
   - the opt-in confirmation

The detail page updates live as Meta reports statuses. You can **Pause / Resume / Cancel** a campaign, and **Retry failed** recipients after fixing the cause.

How sending works:
- Each number has its own BullMQ queue, rate-limited to its **Send rate** (msg/s).
- A campaign that targets more unique customers than the number's **tier** allows in 24 h sends up to the limit and marks the rest *skipped*.
- Meta throughput errors (130429 / 80007 / 4) back the whole number off for 60 s.
- Transient errors (5xx, 131000, 131016, …) retry with exponential backoff, up to 6 attempts.
- Permanent errors (131026 undeliverable, 132xxx template errors, …) fail right away.
- Account-level errors (expired token 190, payment 131042, locked 131031) **auto-pause** the campaign and show the reason.

**Cost estimates** use the price table in Settings → *Pricing* (per country calling code and category). The defaults are approximate: update them from Meta's current rate card. Meta bills you directly; MetaBulk only estimates.

---

## 4. Operations

```bash
cd /opt/metabulk
docker compose logs -f api worker          # logs
docker compose restart api worker          # restart

# Update to a new version
git pull
docker compose up -d --build               # migrations run automatically

# Add another admin/agent: Settings → Team (or re-run the seed with a different SEED_ADMIN_EMAIL)
```

### Automatic deploys (GitHub Actions)

`.github/workflows/deploy.yml` runs on every push or merge to `main`:
1. **Build and test** on GitHub (`npm ci`, `npm run build`, `npm test`). If this fails, nothing is deployed. Pull requests run this step only.
2. **Deploy to VPS.** It connects over SSH and runs `deploy/deploy.sh` on the server, which:
   - backs up the database to `/root/backups/pre-deploy-*.dump` (keeps the last 10)
   - fast-forwards to `origin/main`
   - runs `docker compose up -d --build` (migrations run first)
   - waits for `/healthz`
   - if the app doesn't come back healthy, **rolls the code back** to the previous version and marks the run as failed

Watch runs under the repo's **Actions** tab. **Run workflow** there redeploys `main` by hand.

**One-time setup** (on the VPS as root):
```bash
cd /opt/metabulk && git pull          # gets deploy/deploy.sh

# A key used only by GitHub, restricted to running the deploy script
ssh-keygen -t ed25519 -N "" -C github-deploy -f /root/.ssh/metabulk_deploy
echo "command=\"/opt/metabulk/deploy/deploy.sh\",no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty $(cat /root/.ssh/metabulk_deploy.pub)" >> /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys

cat /root/.ssh/metabulk_deploy        # private key  → secret VPS_SSH_KEY
ssh-keyscan YOUR_VPS_IP 2>/dev/null   # host keys    → secret VPS_KNOWN_HOSTS
```

Then in GitHub → repo **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|---|---|
| `VPS_HOST` | your VPS IP, e.g. `72.60.16.138` |
| `VPS_USER` | `root` |
| `VPS_SSH_KEY` | the full private key, including the `-----BEGIN/END…-----` lines |
| `VPS_KNOWN_HOSTS` | the `ssh-keyscan` output, so GitHub only ever talks to your real server |
| `VPS_PORT` | optional, only if SSH isn't on port 22 |

The private key can only trigger a deploy: the `command=` restriction ignores anything else sent over that SSH connection. If it ever leaks, remove its line from `/root/.ssh/authorized_keys`.

Don't edit files directly in `/opt/metabulk` on the server, except `.env`, which git ignores. Local edits make the fast-forward fail, which stops the deploy. Make changes through GitHub instead.

**Backups.** The database and the media volume hold all state. Keep `.env`, especially `ENCRYPTION_KEY`, somewhere safe as well.

```bash
mkdir -p /root/backups
# Database
docker compose exec -T postgres pg_dump -U metabulk -Fc metabulk > /root/backups/metabulk-$(date +%F).dump
# Media files
docker run --rm -v metabulk_media:/data -v /root/backups:/backup alpine tar czf /backup/media-$(date +%F).tgz -C /data .
```

Nightly cron example (`crontab -e`):
```
15 3 * * * cd /opt/metabulk && docker compose exec -T postgres pg_dump -U metabulk -Fc metabulk > /root/backups/metabulk-$(date +\%F).dump && find /root/backups -mtime +14 -delete
```

Restore: `docker compose exec -T postgres pg_restore -U metabulk -d metabulk --clean < file.dump`.

**Rotating secrets.** Paste a new token or app secret in Settings; it takes effect within 30 s. To regenerate the verify token, update it in Meta's webhook config as well.

**Housekeeping.** The worker deletes expired sessions and processed webhook payloads older than 30 days. Inbound media is downloaded right away, because Meta only keeps it for 30 days.

---

## 5. Local development

Requirements: Node 20+, PostgreSQL 14+ and Redis 6+ running locally (or `docker compose up -d postgres redis` with ports published).

```bash
npm install
cp .env.example .env    # set NODE_ENV=development, APP_URL=http://localhost:5173, ENCRYPTION_KEY, local DATABASE_URL/REDIS_URL
npm run db:migrate      # prisma migrate dev
npm run db:seed
npm run dev:server      # API on :3000
npm run dev:worker      # worker
npm run dev:web         # Vite on :5173 (proxies /api and /webhook to :3000)
npm test                # server unit tests
npm run typecheck
```

To receive real webhooks while developing, expose port 3000 with a tunnel (e.g. `cloudflared tunnel --url http://localhost:3000`) and register `https://<tunnel>/webhook` in Meta.

To test against a fake Graph API, set `META_GRAPH_BASE=http://127.0.0.1:4545` for the server and worker.

---

## 6. Troubleshooting

| Symptom | Check |
|---|---|
| Meta says "The callback URL or verify token couldn't be validated" | HTTPS works (`curl https://YOUR.DOMAIN/healthz`), the verify token matches exactly, and Nginx is reloaded. |
| Incoming messages don't appear | `docker compose logs api` shows `POST /webhook` (if not: subscribe to the `messages` field, click *Subscribe app to WABA*, check the app is **Live**). A `401 Invalid signature` means the app secret is wrong. A `503 Not configured` means the app secret isn't saved. |
| Statuses stay on 🕓 | Same as above: statuses come through the webhook. |
| "24-hour window closed" | The customer hasn't written in 24 h, so send a template. |
| Error 131047 | Re-engagement required: outside the window, so send a template. |
| Error 132001 / 132000 | Template name, language or parameter count doesn't match. Re-sync templates. |
| Error 190 | The token expired or was revoked. Generate a new system-user token. |
| Live updates dot is red | Nginx must not buffer `/api/events` (use the provided config). |

## 7. Notes and limitations

- Template **creation** and editing happen in Meta's WhatsApp Manager; MetaBulk syncs and sends them. Supported template parts are text and media headers, body variables (positional or named) and dynamic URL buttons. Authentication (OTP) templates aren't supported in campaigns.
- Agents see all conversations. Assignment is for routing, not access control.
- Outbound video is supported by the API layer; the inbox UI focuses on images, documents and audio.
- One API process plus one worker is plenty for a small team. Both scale horizontally: SSE fan-out goes through Redis pub/sub, and the queues are shared.
