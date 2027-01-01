# discord-bot

Discord bot for OutbackServers. Polls the shared database for activity and also connects to the Discord gateway for `!commands`.

**Activity channel** (`DISCORD_CHANNEL_ID`):

- 👤 New user signups
- 💝 New paid donations (donor, amount, payment method, message)
- 🛒 New paid orders (game servers, VPS, dedicated)
- 🛒 VPS & dedicated purchases — rich embed with the customer's chosen region, OS, IPs, extras, plan specs and price, so you know exactly what to provision
- ✅ Server provisioned / ❌ Order failed (with error)

**Alerts channel** (`DISCORD_ALERTS_CHANNEL_ID`, falls back to the activity channel):

- 🎫 New support tickets
- 🚨 Failed login attempts
- 💰 Large purchases (≥ `DISCORD_LARGE_ORDER_CENTS`, default 50000)
- 🟢/🟡/🔴/🟠 Node status changes (online, degraded, offline, major outage, maintenance)
- Website / panel / bot service status changes (from the status monitor's `ServiceStatus` table)

**Commands** (any channel the bot can see):

- `!ping` — latency check
- `!help` — command list (embed)
- `!status` — live status embed: website, panel, bot + all nodes
- `!orders [n]` — recent orders
- `!users` — registered user count
- `!update` — owner only (`DISCORD_OWNER_ID`): git pull + install + restart
- `!test` — owner only: sends a sample of every notification type to both channels

## Setup

1. Create an app at <https://discord.com/developers/applications> → **Bot** → copy the token.
2. OAuth2 → URL Generator → scope `bot`, permissions **Send Messages** + **Embed Links** → invite to your server.
3. Enable Developer Mode in Discord → right-click each channel → **Copy Channel ID** (activity + alerts).
4. **Bot → Privileged Gateway Intents → enable "Message Content Intent"** — required for `!commands`.
5. `cp .env.example .env` and fill in `DATABASE_URL` (same DB as the website/panel), `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`, `DISCORD_ALERTS_CHANNEL_ID`, `DISCORD_OWNER_ID` (your Discord user ID).
6. `npm install && npm run generate && npm start`

Windows: `start.bat`. Linux: `./start.sh` or the included `discord-bot.service` systemd unit (edit paths first).

State (seen orders, node/service statuses, last signup check) is kept in `.discord-bot-state.json` — delete it to reset. On first run it primes existing orders and statuses so nothing old gets posted.

Optional env vars: `DISCORD_BOT_POLL_MS` (default 15000), `SELF_UPDATE=0` to disable auto-update checks, `SELF_UPDATE_INTERVAL_MIN` (default 60), `DATABASE_CA_CERT_PATH` / `PGSSL_INSECURE` for the DB SSL config (same as the website).
