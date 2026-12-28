# NEXORA Telegram Bot (Cloudflare Worker)

This package contains a credential-free Worker. No old Telegram token is embedded anywhere.

## Required setup
1. Use the EXISTING Cloudflare D1 database `nexora-db` — the same database bound as `DB` in the NEXORA Control Center Worker. Do not create a separate database.
2. Put your existing D1 database ID in `wrangler.toml` (not a secret).
3. Create Worker secrets:
   - `BOT_TOKEN`: new token from BotFather
   - `WEBHOOK_SECRET`: random secret string, 32+ characters
   - `ADMIN_IDS`: comma-separated Telegram numeric admin IDs (e.g. your own ID)
4. Deploy the Worker.
5. Set the Telegram webhook:
   `https://api.telegram.org/bot<NEW_BOT_TOKEN>/setWebhook?url=https://<WORKER_SUBDOMAIN>.workers.dev/telegram/webhook&secret_token=<WEBHOOK_SECRET>`
   Prefer URL-encoding the secret. Never share the URL/token.
6. Open `https://<WORKER_SUBDOMAIN>.workers.dev/health` and confirm `{"ok":true,"database":true}`.
7. In Cloudflare D1 console, add payment instructions:
   `INSERT INTO bot_meta(k,v) VALUES('payment_instructions','روش پرداخت را اینجا بنویسید') ON CONFLICT(k) DO UPDATE SET v=excluded.v;`
   Plans are seeded on first webhook request.

## Flow
- User chooses a plan; order is pending payment.
- User sends payment receipt; admin receives it with Approve/Reject buttons.
- Only after admin approval is a subscription row activated.
- Bot tells the user to send `/link`.
- `/link` generates a random six-digit code. Only SHA-256 hash is stored; code expires after 10 minutes and can be used once by the Control Center API.
- If the code expires, nothing happens to the subscription. User simply sends `/link` again to get a fresh code. The previous code remains invalid.
- Android exchanges the code through the existing Control Center routes:
  POST /api/v1/account/link
  GET /api/v1/account/subscription
  POST /api/v1/account/unlink

## Important limitations
- Payment is manual receipt review, not an automated gateway.
- This integration displays subscription status in the app. It does not itself provision VPN configurations, enforce GB quotas, or seat limits.
- Do not deploy this bot with a different D1 database. Otherwise codes/subscriptions won't be visible to the Control Center.
