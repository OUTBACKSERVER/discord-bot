/**
 * OutbackServers Discord notification bot.
 *
 * Polls the database and posts to a Discord channel via the bot REST API:
 *   - new user signups
 *   - new paid orders (game servers, VPS, dedicated)
 *   - failed orders
 *   - node online/offline/degraded/maintenance transitions
 *
 * Setup:
 *   1. Create an app at https://discord.com/developers/applications, add a bot,
 *      copy the token.
 *   2. Invite the bot to your server with the "Send Messages" permission.
 *   3. Enable Developer Mode in Discord → right-click the target channel →
 *      Copy Channel ID.
 *   4. Copy .env.example to .env and fill in DATABASE_URL, DISCORD_BOT_TOKEN
 *      and DISCORD_CHANNEL_ID.
 *   5. npm install && npm run generate && npm start
 */

import { readFileSync, writeFileSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { Client, GatewayIntentBits, EmbedBuilder } from "discord.js";
import { randomUUID } from "crypto";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Load .env (Node >= 20.12). Falls back silently if the file is absent.
try {
  process.loadEnvFile(join(ROOT, ".env"));
} catch {}

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const CHANNEL_ID = process.env.DISCORD_CHANNEL_ID;
const OWNER_ID = process.env.DISCORD_OWNER_ID;
const POLL_MS = Number(process.env.DISCORD_BOT_POLL_MS ?? 15000);
const STATE_FILE = join(ROOT, ".discord-bot-state.json");

type State = {
  lastUserAt: string;
  seenOrders: string[];
  nodeStatus: Record<string, string>;
  primed?: boolean;
};

function loadState(): State {
  try {
    if (existsSync(STATE_FILE)) {
      return { lastUserAt: "", seenOrders: [], nodeStatus: {}, ...JSON.parse(readFileSync(STATE_FILE, "utf8")) };
    }
  } catch {}
  return { lastUserAt: new Date(0).toISOString(), seenOrders: [], nodeStatus: {} };
}

function saveState(s: State) {
  s.seenOrders = s.seenOrders.slice(-1000);
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

async function post(content: string) {
  if (!TOKEN || !CHANNEL_ID) return;
  const res = await fetch(`https://discord.com/api/v10/channels/${CHANNEL_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bot ${TOKEN}` },
    body: JSON.stringify({ content: content.slice(0, 1900) }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[discord] POST failed ${res.status}: ${body.slice(0, 200)}`);
  }
}

/** git pull + install + prisma generate. Returns true if an update was applied. */
async function runSelfUpdate(): Promise<boolean> {
  if (process.env.SELF_UPDATE === "0" || !existsSync(join(ROOT, ".git"))) return false;
  const { execSync } = await import("node:child_process");
  const branch = execSync("git rev-parse --abbrev-ref HEAD", { cwd: ROOT }).toString().trim();
  execSync(`git fetch origin ${branch} --quiet`, { cwd: ROOT, timeout: 60_000 });
  const behind = parseInt(
    execSync(`git rev-list --count HEAD..origin/${branch}`, { cwd: ROOT }).toString().trim(),
    10,
  );
  if (!behind) return false;
  console.log(`[discord-bot] ${behind} update(s) found — pulling`);
  execSync("git pull --ff-only", { cwd: ROOT, stdio: "inherit", timeout: 120_000 });
  execSync("npm install", { cwd: ROOT, stdio: "inherit", timeout: 600_000 });
  execSync("npx prisma generate", { cwd: ROOT, stdio: "inherit", timeout: 120_000 });
  return true;
}

function restart() {
  console.log("[discord-bot] exiting for restart");
  setTimeout(() => process.exit(0), 1500);
}

const money = (cents: number, currency: string) =>
  `${currency.toUpperCase() === "EUR" ? "€" : currency.toUpperCase() === "GBP" ? "£" : "$"}${(cents / 100).toFixed(2)}`;

async function main() {
  if (!TOKEN || !CHANNEL_ID) {
    console.error("[discord-bot] Missing DISCORD_BOT_TOKEN or DISCORD_CHANNEL_ID in .env — exiting.");
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) {
    console.error("[discord-bot] Missing DATABASE_URL in .env — exiting.");
    process.exit(1);
  }

  const { prisma } = await import("./prisma");
  const state = loadState();
  const seen = new Set(state.seenOrders);
  const lastUserAt = new Date(state.lastUserAt);

  // Prime the order list so we don't spam old orders on first run.
  if (!state.primed) {
    const existing = await prisma.order.findMany({ select: { id: true }, orderBy: { createdAt: "desc" }, take: 500 });
    for (const o of existing) seen.add(o.id);
    state.seenOrders = [...seen];
    // Don't announce every existing user as a "new signup" on first run.
    state.lastUserAt = new Date().toISOString();
    lastUserAt.setTime(Date.now());
    state.primed = true;
    saveState(state);
    console.log(`[discord-bot] Primed ${seen.size} existing orders — only new activity will be posted.`);
  }

  console.log(`[discord-bot] Polling every ${POLL_MS / 1000}s → channel ${CHANNEL_ID}`);

  // Prime node statuses silently.
  const nodes = await prisma.node.findMany({ select: { id: true, name: true, status: true } });
  for (const n of nodes) state.nodeStatus[n.id] = n.status;
  saveState(state);

  setInterval(async () => {
    try {
      // Self-report heartbeat — the status page/embed reads this row. If the
      // bot dies the row goes stale and shows offline.
      await prisma.$executeRaw`
        INSERT INTO "ServiceStatus" (id, key, label, status, message, "updatedAt")
        VALUES (${randomUUID()}, 'discord-bot', 'Discord Bot', 'OPERATIONAL'::"HealthStatus", 'Gateway + DB polling', NOW())
        ON CONFLICT (key) DO UPDATE
        SET status = 'OPERATIONAL'::"HealthStatus", message = 'Gateway + DB polling', "updatedAt" = NOW()`;

      // ---- New signups ----
      const users = await prisma.user.findMany({
        where: { createdAt: { gt: lastUserAt } },
        orderBy: { createdAt: "asc" },
        take: 20,
        select: { id: true, username: true, email: true, createdAt: true },
      });
      for (const u of users) {
        await post(`👤 **New signup:** \`${u.username}\` (${u.email})`);
      }
      if (users.length) {
        state.lastUserAt = users[users.length - 1].createdAt.toISOString();
        lastUserAt.setTime(users[users.length - 1].createdAt.getTime());
      }

      // ---- New / updated orders ----
      const orders = await prisma.order.findMany({
        where: {
          status: { in: ["PAID", "PROVISIONING", "PROVISIONED", "FAILED"] },
          updatedAt: { gt: new Date(Date.now() - POLL_MS * 4) },
        },
        orderBy: { updatedAt: "asc" },
        take: 50,
        include: {
          user: { select: { username: true } },
          product: { select: { name: true, type: true } },
          game: { select: { name: true } },
        },
      });
      for (const o of orders) {
        if (seen.has(o.id)) continue;
        seen.add(o.id);
        state.seenOrders.push(o.id);

        const kind = o.game?.name ?? `${o.product.type === "dedicated" ? "Dedicated" : o.product.type === "vps" ? "VPS" : "Game"} — ${o.product.name}`;
        const who = `\`${o.user.username}\``;

        if (o.status === "FAILED") {
          await post(`❌ **Order failed:** ${kind} — ${who} — ${money(o.totalCents, o.currency)}\n${o.error ? `Error: ${o.error.slice(0, 300)}` : ""}`);
        } else if (o.status === "PAID") {
          await post(`🛒 **New order:** ${kind} — ${who} — ${money(o.totalCents, o.currency)} (${o.billingPeriod})`);
        } else if (o.status === "PROVISIONED") {
          await post(`✅ **Server provisioned:** ${o.name || kind} — ${who}`);
        }
      }

      // ---- Node status changes ----
      const freshNodes = await prisma.node.findMany({ select: { id: true, name: true, status: true, region: true } });
      for (const n of freshNodes) {
        const prev = state.nodeStatus[n.id];
        if (prev !== undefined && prev !== n.status) {
          const label = n.region ? `${n.name} (${n.region})` : n.name;
          if (n.status === "OPERATIONAL") await post(`🟢 **Node online:** ${label}`);
          else if (n.status === "DEGRADED") await post(`🟡 **Node degraded:** ${label}`);
          else if (n.status === "OFFLINE") await post(`🔴 **Node offline:** ${label}`);
          else if (n.status === "MAJOR_OUTAGE") await post(`🔴 **Node major outage:** ${label}`);
          else if (n.status === "MAINTENANCE") await post(`🟠 **Node maintenance:** ${label}`);
        }
        state.nodeStatus[n.id] = n.status;
      }

      saveState(state);
    } catch (err) {
      console.error("[discord-bot] poll error:", err);
    }
  }, POLL_MS);

  // ---- Discord gateway: !commands ----
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent, // privileged — must be enabled in the dev portal
    ],
  });

  client.once("clientReady", (c) => {
    console.log(`[discord-bot] Gateway connected as ${c.user.tag}`);
  });

  client.on("messageCreate", async (msg) => {
    try {
      if (msg.author.bot || !msg.content.startsWith("!")) return;
      const [cmd, ...args] = msg.content.slice(1).trim().split(/\s+/);
      const name = cmd.toLowerCase();
      const reply = (text: string) => msg.reply({ content: text.slice(0, 1900), allowedMentions: { repliedUser: false } });

      switch (name) {
        case "ping":
          await reply(`Pong! Gateway latency: ${client.ws.ping}ms`);
          break;

        case "help":
          await reply(
            [
              "**Commands:**",
              "`!ping` — check the bot is alive",
              "`!help` — this message",
              "`!status` — node status overview",
              "`!orders [n]` — recent orders (default 5)",
              "`!users` — total registered users",
              OWNER_ID ? "`!update` — pull latest code and restart (owner only)" : null,
            ].filter(Boolean).join("\n"),
          );
          break;

        case "status": {
          type SvcRow = { key: string; label: string; status: string; message: string; updatedAt: Date };
          type NodeStatRow = { nodeId: string; status: string; message: string };
          const [svcRows, nodeRows, nodeStatRows] = await Promise.all([
            prisma.$queryRaw<SvcRow[]>`SELECT key, label, status, message, "updatedAt" FROM "ServiceStatus"`,
            prisma.node.findMany({
              select: { id: true, name: true, region: true, location: true, status: true, maintenance: true, lastSeenAt: true },
              orderBy: { name: "asc" },
            }),
            prisma.$queryRaw<NodeStatRow[]>`SELECT "nodeId", status, message FROM "NodeStatus"`,
          ]);

          const svcMap = new Map(svcRows.map((r) => [r.key, r]));
          const nodeStatMap = new Map(nodeStatRows.map((r) => [r.nodeId, r]));
          const SVC_STALE_MS = 3 * 60_000;
          const NODE_STALE_MS = 60_000;
          const icon = (s: string) =>
            s === "OPERATIONAL" ? "🟢" : s === "DEGRADED" ? "🟡" : s === "MAINTENANCE" ? "🟠" : "🔴";
          const worst = (a: string, b: string) =>
            ({ OPERATIONAL: 0, DEGRADED: 1, MAINTENANCE: 1, MAJOR_OUTAGE: 2, OFFLINE: 2 } as Record<string, number>)[b] >
            ({ OPERATIONAL: 0, DEGRADED: 1, MAINTENANCE: 1, MAJOR_OUTAGE: 2, OFFLINE: 2 } as Record<string, number>)[a]
              ? b
              : a;

          let overall = "OPERATIONAL";
          const fields: { name: string; value: string; inline?: boolean }[] = [];

          for (const key of ["website", "panel", "discord-bot"]) {
            const row = svcMap.get(key);
            let status = row?.status ?? "OFFLINE";
            let note = row?.message ?? "";
            if (row && Date.now() - new Date(row.updatedAt).getTime() > SVC_STALE_MS) {
              status = "OFFLINE";
              note = "No recent check";
            }
            overall = worst(overall, status);
            fields.push({
              name: `${icon(status)} ${row?.label ?? key}`,
              value: `**${status.toLowerCase().replace(/_/g, " ")}**${note ? ` — ${note}` : ""}`,
              inline: true,
            });
          }

          const nodeLines = nodeRows.map((n) => {
            const stat = nodeStatMap.get(n.id);
            const stale = !n.lastSeenAt || Date.now() - n.lastSeenAt.getTime() > NODE_STALE_MS;
            const status = stale ? "OFFLINE" : n.maintenance ? "MAINTENANCE" : (stat?.status ?? n.status);
            overall = worst(overall, status);
            const seen = stale ? "no heartbeat" : stat?.message || "";
            return `${icon(status)} **${n.name}**${n.region ? ` (${n.region})` : ""} — ${status.toLowerCase().replace(/_/g, " ")}${seen ? ` · ${seen}` : ""}`;
          });
          if (nodeLines.length) {
            // Discord field value limit is 1024 chars — chunk the node list.
            let chunk = "";
            let idx = 0;
            const chunks: string[] = [];
            for (const line of nodeLines) {
              if ((chunk + line + "\n").length > 1000) {
                chunks.push(chunk);
                chunk = "";
              }
              chunk += line + "\n";
            }
            if (chunk) chunks.push(chunk);
            for (const c of chunks) {
              idx++;
              fields.push({ name: idx === 1 ? "🖥️ Nodes" : "Nodes (cont.)", value: c.trim() });
            }
          } else {
            fields.push({ name: "🖥️ Nodes", value: "No nodes registered." });
          }

          const colors: Record<string, number> = {
            OPERATIONAL: 0x57f287,
            DEGRADED: 0xfee75c,
            MAINTENANCE: 0x5865f2,
            MAJOR_OUTAGE: 0xed4245,
            OFFLINE: 0xed4245,
          };
          const embed = new EmbedBuilder()
            .setTitle("OutbackServers — Status")
            .setColor(colors[overall] ?? 0x99aab5)
            .setDescription(`**Overall:** ${overall.toLowerCase().replace(/_/g, " ")}`)
            .addFields(fields)
            .setTimestamp();
          await msg.reply({ embeds: [embed] });
          break;
        }

        case "orders": {
          const n = Math.min(Math.max(parseInt(args[0] ?? "5", 10) || 5, 1), 15);
          const orders = await prisma.order.findMany({
            orderBy: { createdAt: "desc" },
            take: n,
            include: { user: { select: { username: true } }, game: { select: { name: true } }, product: { select: { name: true, type: true } } },
          });
          if (!orders.length) return reply("No orders yet.");
          const lines = orders.map((o) => {
            const kind = o.game?.name ?? `${o.product.type === "dedicated" ? "Dedicated" : o.product.type === "vps" ? "VPS" : "Game"}`;
            return `• **${kind}** — \`${o.user.username}\` — ${money(o.totalCents, o.currency)} — ${o.status.toLowerCase().replace(/_/g, " ")}`;
          });
          await reply(`**Recent orders**\n${lines.join("\n")}`);
          break;
        }

        case "users": {
          const count = await prisma.user.count();
          await reply(`**Users:** ${count} registered`);
          break;
        }

        case "update": {
          if (!OWNER_ID || msg.author.id !== OWNER_ID) {
            await reply("⛔ Only the bot owner can run !update.");
            break;
          }
          await reply("🔄 Checking for updates…");
          try {
            if (await runSelfUpdate()) {
              await msg.channel.send("✅ Update applied — restarting now.");
              restart();
            } else {
              await msg.channel.send("✅ Already up to date.");
            }
          } catch (e) {
            await msg.channel.send(`❌ Update failed: ${e instanceof Error ? e.message.slice(0, 300) : "unknown error"}`);
          }
          break;
        }
      }
    } catch (e) {
      console.error("[discord-bot] command error:", e);
    }
  });

  client.login(TOKEN).catch((e) => console.error("[discord-bot] gateway login failed:", e));

  // ---- Self-update: if this directory is a git checkout tracking a remote,
  // pull + install + restart when new commits land. Disable with
  // SELF_UPDATE=0. Interval via SELF_UPDATE_INTERVAL_MIN (default 60). ----
  const selfUpdateMin = Number(process.env.SELF_UPDATE_INTERVAL_MIN ?? 60);
  if (process.env.SELF_UPDATE !== "0" && selfUpdateMin > 0 && existsSync(join(ROOT, ".git"))) {
    console.log(`[discord-bot] self-update check every ${selfUpdateMin}m`);
    setInterval(async () => {
      try {
        if (await runSelfUpdate()) restart();
      } catch (e) {
        console.error("[discord-bot] self-update error:", e);
      }
    }, selfUpdateMin * 60_000);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
