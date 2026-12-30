# discord-bot

Discord notification bot for OutbackServers. Polls the shared database and posts to a Discord channel:

- 👤 New user signups
- 🛒 New paid orders (game servers, VPS, dedicated)
- ✅ Server provisioned / ❌ Order failed (with error)
- 🟢/🟡/🔴/🟠 Node status changes (online, degraded, offline, major outage, maintenance)

## Setup

1. Create an app at <https://discord.com/developers/applications> → **Bot** → copy the token.
2. OAuth2 → URL Generator → scope `bot`, permission **Send Messages** → invite to your server.
3. Enable Developer Mode in Discord → right-click the channel → **Copy Channel ID**.
4. `cp .env.example .env` and fill in `DATABASE_URL` (same DB as the website/panel), `DISCORD_BOT_TOKEN`, `DISCORD_CHANNEL_ID`.
5. `npm install && npm run generate && npm start`

Windows: `start.bat`. Linux: `./start.sh` or the included `discord-bot.service` systemd unit (edit paths first).

State (seen orders, node statuses, last signup check) is kept in `.discord-bot-state.json` — delete it to reset. On first run it primes existing orders so nothing old gets posted.

Optional env vars: `DISCORD_BOT_POLL_MS` (default 15000), `DATABASE_CA_CERT_PATH` / `PGSSL_INSECURE` for the DB SSL config (same as the website).
