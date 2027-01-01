/**
 * OutbackServers Discord notification bot.
 *
 * Polls the database and posts to a Discord channel via the bot REST API:
 *   - new user signups
 *   - new paid donations
 *   - new support tickets (alerts channel)
 *   - failed login attempts (alerts channel)
 *   - large purchases ≥ DISCORD_LARGE_ORDER_CENTS (alerts channel)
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
// Status alerts (node/service transitions) + purchase alerts go here.
// Falls back to the main channel when unset.
const ALERTS_CHANNEL_ID = process.env.DISCORD_ALERTS_CHANNEL_ID || CHANNEL_ID;
const OWNER_ID = process.env.DISCORD_OWNER_ID;
const POLL_MS = Number(process.env.DISCORD_BOT_POLL_MS ?? 15000);
// Orders at or above this many cents (in the order's currency) also alert.
const LARGE_ORDER_CENTS = Number(process.env.DISCORD_LARGE_ORDER_CENTS ?? 50000);
const STATE_FILE = join(ROOT, ".discord-bot-state.json");

type State = {
  lastUserAt: string;
  lastTicketAt: string;
  lastLoginCheckAt: string;
  seenOrders: string[];
  seenPayments: string[];
  nodeStatus: Record<string, string>;
  serviceStatus: Record<string, string>;
  svcSince: Record<string, string>;
  nodeSince: Record<string, string>;
  statusMsgId?: string;
  servicesPrimed?: boolean;
  paymentsPrimed?: boolean;
  primed?: boolean;
};

function loadState(): State {
  try {
    if (existsSync(STATE_FILE)) {
      return {
        lastUserAt: "", lastTicketAt: "", lastLoginCheckAt: "", seenOrders: [], seenPayments: [], nodeStatus: {}, serviceStatus: {},
        svcSince: {}, nodeSince: {},
        ...JSON.parse(readFileSync(STATE_FILE, "utf8")),
      };
    }
  } catch {}
  return {
    lastUserAt: new Date(0).toISOString(), lastTicketAt: "", lastLoginCheckAt: "", seenOrders: [], seenPayments: [], nodeStatus: {}, serviceStatus: {},
    svcSince: {}, nodeSince: {},
  };
}

function saveState(s: State) {
  s.seenOrders = s.seenOrders.slice(-1000);
  s.seenPayments = s.seenPayments.slice(-1000);
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}

type DiscordPayload = { content?: string; embeds?: EmbedBuilder[] };

async function postTo(channelId: string | undefined, payload: DiscordPayload) {
  if (!TOKEN || !channelId) return;
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bot ${TOKEN}` },
    body: JSON.stringify({
      ...(payload.content ? { content: payload.content.slice(0, 1900) } : {}),
      ...(payload.embeds?.length ? { embeds: payload.embeds } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[discord] POST failed ${res.status}: ${body.slice(0, 200)}`);
  }
}

const post = (payload: DiscordPayload) => postTo(CHANNEL_ID, payload);
const alert = (payload: DiscordPayload) => postTo(ALERTS_CHANNEL_ID, payload);

const fmtDur = (ms: number) => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
};
const isDown = (s: string) => s === "OFFLINE" || s === "MAJOR_OUTAGE";

const STATUS_ICON: Record<string, string> = {
  OPERATIONAL: "🟢", DEGRADED: "🟡", MAINTENANCE: "🟠", MAJOR_OUTAGE: "🔴", OFFLINE: "🔴",
};
const STATUS_COLOR: Record<string, number> = {
  OPERATIONAL: 0x57f287, DEGRADED: 0xfee75c, MAINTENANCE: 0x5865f2, MAJOR_OUTAGE: 0xed4245, OFFLINE: 0xed4245,
};
const statusLabel = (s: string) => s.toLowerCase().replace(/_/g, " ");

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

const money = (cents: number, currency: string) => {
  const c = currency.toUpperCase();
  const sym = c === "AUD" ? "A$" : c === "USD" ? "US$" : c === "EUR" ? "€" : c === "GBP" ? "£" : "$";
  return `${sym}${(cents / 100).toFixed(2)}`;
};

/** Render an order.config JSON blob as "**Key:** value" lines. */
function configLines(config: unknown): string[] {
  if (!config || typeof config !== "object" || Array.isArray(config)) return [];
  return Object.entries(config as Record<string, unknown>)
    .filter(([, v]) => v !== "" && v !== null && v !== undefined)
    .map(([k, v]) => {
      const label = k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());
      const val = typeof v === "object" ? JSON.stringify(v) : String(v);
      return `**${label}:** ${val}`;
    });
}

/** Rich embed for VPS/dedicated purchases — everything needed to provision. */
function purchaseEmbed(o: {
  name: string; totalCents: number; currency: string; billingPeriod: string; months: number;
  status: string; config: unknown; product: { name: string; type: string; cpuCores: number; cpuThreads: number; memoryMb: number; diskMb: number; bandwidth: string };
  user: { username: string }; orderId?: string;
}) {
  const isVps = o.product.type === "vps";
  const specs = [
    o.product.cpuCores ? `${o.product.cpuCores}c/${o.product.cpuThreads || o.product.cpuCores}t` : "",
    o.product.memoryMb ? `${Math.round(o.product.memoryMb / 1024)}GB RAM` : "",
    o.product.diskMb ? `${Math.round(o.product.diskMb / 1024)}GB disk` : "",
    o.product.bandwidth || "",
  ].filter(Boolean).join(" · ") || "—";

  const embed = new EmbedBuilder()
    .setTitle(`🛒 New ${isVps ? "VPS" : "Dedicated Server"} order`)
    .setColor(0xf0b232)
    .setDescription(`**${o.user.username}** bought **${o.product.name}** — ${money(o.totalCents, o.currency)} (${o.billingPeriod} × ${o.months})`)
    .addFields(
      { name: "Plan", value: o.product.name, inline: true },
      { name: "Status", value: statusLabel(o.status), inline: true },
      { name: "Specs", value: specs, inline: false },
    );

  const lines = configLines(o.config);
  if (lines.length) embed.addFields({ name: "Customer configuration", value: lines.join("\n").slice(0, 1024) });
  if (o.name) embed.addFields({ name: "Server name", value: `\`${o.name}\``, inline: true });
  embed.setTimestamp();
  return embed;
}

function ticketEmbed(t: {
  subject: string; category: string; priority: string; status: string;
  createdAt: Date; username: string;
}) {
  const cat = t.category.replace(/_/g, " ");
  return new EmbedBuilder()
    .setTitle("🎫 New support ticket")
    .setColor(0xfee75c)
    .addFields(
      { name: "Subject", value: t.subject.slice(0, 256), inline: false },
      { name: "Customer", value: `\`${t.username}\``, inline: true },
      { name: "Category", value: cat, inline: true },
      { name: "Priority", value: t.priority.toLowerCase(), inline: true },
    )
    .setTimestamp(t.createdAt);
}

function failedLoginEmbed(l: {
  ip: string | null; userAgent: string | null; createdAt: Date;
  username: string | null; email: string | null;
}) {
  const who = l.username ?? l.email ?? "unknown account";
  return new EmbedBuilder()
    .setTitle("🚨 Failed login attempt")
    .setColor(0xed4245)
    .addFields(
      { name: "Account", value: who ? `\`${who}\`` : "unknown", inline: true },
      { name: "IP", value: l.ip ?? "unknown", inline: true },
    )
    .setDescription((l.userAgent ?? "").slice(0, 256) || "—")
    .setTimestamp(l.createdAt);
}

function largeOrderEmbed(o: {
  name: string; totalCents: number; currency: string; status: string;
  product: { name: string; type: string }; game?: { name: string } | null; user: { username: string };
}) {
  const kind = o.game?.name ?? `${o.product.type === "dedicated" ? "Dedicated" : o.product.type === "vps" ? "VPS" : "Game"} — ${o.product.name}`;
  return new EmbedBuilder()
    .setTitle("💰 Large purchase")
    .setColor(0xf0b232)
    .addFields(
      { name: "Item", value: kind, inline: false },
      { name: "Customer", value: `\`${o.user.username}\``, inline: true },
      { name: "Total", value: money(o.totalCents, o.currency), inline: true },
      { name: "Status", value: statusLabel(o.status), inline: true },
    )
    .setTimestamp();
}

function donationEmbed(p: {
  amountCents: number; currency: string; provider: string; memo: string | null;
  createdAt: Date; user: { username: string } | null;
}) {
  const message = p.memo?.replace(/^Donation:?\s*/i, "").trim();
  const embed = new EmbedBuilder()
    .setTitle("💝 New donation")
    .setColor(0xeb459e)
    .addFields(
      { name: "From", value: p.user ? `\`${p.user.username}\`` : "Anonymous", inline: true },
      { name: "Amount", value: money(p.amountCents, p.currency), inline: true },
      { name: "Via", value: p.provider ? p.provider[0].toUpperCase() + p.provider.slice(1) : "—", inline: true },
    )
    .setTimestamp(p.createdAt);
  if (message) embed.addFields({ name: "Message", value: message.slice(0, 1024) });
  return embed;
}

function signupEmbed(u: { username: string; createdAt: Date }) {
  return new EmbedBuilder()
    .setTitle("👤 New user")
    .setColor(0x5865f2)
    .addFields({ name: "Username", value: `\`${u.username}\``, inline: true })
    .setTimestamp(u.createdAt);
}

function orderEmbed(o: {
  name: string; totalCents: number; currency: string; billingPeriod: string; months: number;
  status: string; error?: string | null;
  product: { name: string; type: string }; game?: { name: string } | null; user: { username: string };
}) {
  const kind = o.game?.name ?? `${o.product.type === "dedicated" ? "Dedicated" : o.product.type === "vps" ? "VPS" : "Game"} — ${o.product.name}`;
  const failed = o.status === "FAILED";
  const provisioned = o.status === "PROVISIONED";
  const embed = new EmbedBuilder()
    .setTitle(failed ? "❌ Order failed" : provisioned ? "✅ Server provisioned" : "🛒 New order")
    .setColor(failed ? 0xed4245 : provisioned ? 0x57f287 : 0x5865f2)
    .addFields(
      { name: "Item", value: kind, inline: false },
      { name: "Customer", value: `\`${o.user.username}\``, inline: true },
      { name: "Total", value: money(o.totalCents, o.currency), inline: true },
      { name: "Billing", value: `${o.billingPeriod} × ${o.months}`, inline: true },
    );
  if (o.name) embed.addFields({ name: "Name", value: `\`${o.name}\``, inline: true });
  if (o.error) embed.addFields({ name: "Error", value: o.error.slice(0, 900) });
  embed.setTimestamp();
  return embed;
}

function nodeAlertEmbed(name: string, region: string, status: string, message = "") {
  const embed = new EmbedBuilder()
    .setTitle(`${STATUS_ICON[status] ?? "⚪"} Node ${statusLabel(status)}`)
    .setColor(STATUS_COLOR[status] ?? 0x99aab5)
    .addFields({ name: "Node", value: region ? `${name} (${region})` : name })
    .setTimestamp();
  if (message) embed.setDescription(message);
  return embed;
}

function serviceAlertEmbed(label: string, status: string, message: string) {
  return new EmbedBuilder()
    .setTitle(`${STATUS_ICON[status] ?? "⚪"} ${label}: ${statusLabel(status)}`)
    .setColor(STATUS_COLOR[status] ?? 0x99aab5)
    .setDescription(message || statusLabel(status))
    .setTimestamp();
}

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

  // New-ish features start from "now" so history isn't spammed.
  if (!state.lastTicketAt) state.lastTicketAt = new Date().toISOString();
  if (!state.lastLoginCheckAt) state.lastLoginCheckAt = new Date().toISOString();

  const seen = new Set(state.seenOrders);
  const seenPayments = new Set(state.seenPayments);
  const lastUserAt = new Date(state.lastUserAt);

  // One-time backfill: don't announce donations that were already paid before
  // this feature existed (or before the bot last ran with it).
  if (!state.paymentsPrimed) {
    const existing = await prisma.payment.findMany({
      where: { status: "paid", memo: { startsWith: "Donation" } },
      select: { id: true },
      take: 1000,
    });
    for (const p of existing) seenPayments.add(p.id);
    state.seenPayments = [...seenPayments];
    state.paymentsPrimed = true;
    saveState(state);
    console.log(`[discord-bot] Primed ${existing.length} existing donations — only new ones will be posted.`);
  }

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

  // Prime node + service statuses silently so we only alert on real transitions.
  const nodes = await prisma.node.findMany({ select: { id: true, name: true, status: true } });
  for (const n of nodes) state.nodeStatus[n.id] = n.status;
  const svcRows = await prisma.serviceStatus.findMany({ select: { key: true, status: true, updatedAt: true } });
  for (const s of svcRows) {
    state.serviceStatus[s.key] = s.status;
    state.svcSince[s.key] = s.updatedAt.toISOString();
  }
  state.servicesPrimed = true;
  for (const n of nodes) state.nodeSince[n.id] = new Date().toISOString();
  saveState(state);

  // ---- Live status board: one message in the alerts channel, edited every
  // poll with current status + uptime/downtime. ----
  const SVC_STALE_MS = 3 * 60_000;
  const NODE_STALE_MS = 60_000;

  async function refreshStatusBoard() {
    const since24h = new Date(Date.now() - 24 * 3600_000);
    const [services, metrics, nodes, nodeStatRows] = await Promise.all([
      prisma.serviceStatus.findMany({ orderBy: { key: "asc" } }),
      prisma.serviceMetric.findMany({
        where: { checkedAt: { gte: since24h } },
        select: { key: true, status: true },
      }),
      prisma.node.findMany({
        select: { id: true, name: true, region: true, status: true, maintenance: true, lastSeenAt: true },
        orderBy: { name: "asc" },
      }),
      prisma.$queryRaw<{ nodeId: string; status: string; message: string }[]>`
        SELECT "nodeId", status, message FROM "NodeStatus"`,
    ]);
    const nodeStatMap = new Map(nodeStatRows.map((r) => [r.nodeId, r]));
    const metricMap = new Map<string, { total: number; up: number }>();
    for (const m of metrics) {
      const e = metricMap.get(m.key) ?? { total: 0, up: 0 };
      e.total++;
      if (m.status !== "MAJOR_OUTAGE" && m.status !== "OFFLINE") e.up++;
      metricMap.set(m.key, e);
    }

    let overall = "OPERATIONAL";
    const worst = (a: string, b: string) =>
      ({ OPERATIONAL: 0, DEGRADED: 1, MAINTENANCE: 1, MAJOR_OUTAGE: 2, OFFLINE: 2 } as Record<string, number>)[b] >
      ({ OPERATIONAL: 0, DEGRADED: 1, MAINTENANCE: 1, MAJOR_OUTAGE: 2, OFFLINE: 2 } as Record<string, number>)[a]
        ? b
        : a;

    const embed = new EmbedBuilder()
      .setTitle("OutbackServers — Live Status")
      .setColor(0x5865f2)
      .setTimestamp();

    for (const s of services) {
      const stale = Date.now() - new Date(s.updatedAt).getTime() > SVC_STALE_MS;
      const eff = stale ? "OFFLINE" : s.status;
      overall = worst(overall, eff);
      const met = metricMap.get(s.key);
      const uptime = met?.total ? ` · 24h uptime ${((met.up / met.total) * 100).toFixed(1)}%` : "";
      const sinceMs = Date.now() - new Date(state.svcSince[s.key] ?? s.updatedAt).getTime();
      const streak = `${isDown(eff) ? "down" : "up"} ${fmtDur(sinceMs)}`;
      embed.addFields({
        name: `${STATUS_ICON[eff] ?? "⚪"} ${s.label}`,
        value: `**${statusLabel(eff)}**${stale ? " (no recent check)" : ""}${uptime}\n${streak}`,
        inline: true,
      });
    }

    const nodeLines: string[] = [];
    for (const n of nodes) {
      const stat = nodeStatMap.get(n.id);
      const stale = !n.lastSeenAt || Date.now() - n.lastSeenAt.getTime() > NODE_STALE_MS;
      const eff = stale ? "OFFLINE" : n.maintenance ? "MAINTENANCE" : (stat?.status ?? n.status);
      overall = worst(overall, eff);
      const sinceMs = Date.now() - new Date(state.nodeSince[n.id] ?? Date.now()).getTime();
      nodeLines.push(
        `${STATUS_ICON[eff] ?? "⚪"} **${n.name}**${n.region ? ` (${n.region})` : ""} — ${statusLabel(eff)} · ${isDown(eff) ? "down" : "up"} ${fmtDur(sinceMs)}`,
      );
    }
    if (nodeLines.length) {
      let chunk = "";
      let idx = 0;
      for (const line of nodeLines) {
        if ((chunk + line + "\n").length > 1000) {
          idx++;
          embed.addFields({ name: idx === 1 ? "🖥️ Nodes" : "Nodes (cont.)", value: chunk.trim() });
          chunk = "";
        }
        chunk += line + "\n";
      }
      if (chunk) {
        idx++;
        embed.addFields({ name: idx === 1 ? "🖥️ Nodes" : "Nodes (cont.)", value: chunk.trim() });
      }
    } else {
      embed.addFields({ name: "🖥️ Nodes", value: "No nodes registered." });
    }

    embed.setColor(STATUS_COLOR[overall] ?? 0x99aab5);
    embed.setDescription(`**Overall:** ${statusLabel(overall)} — refreshes every ${POLL_MS / 1000}s`);

    // Edit the existing board message; post a new one if it's gone.
    const headers = { "Content-Type": "application/json", Authorization: `Bot ${TOKEN}` };
    const base = `https://discord.com/api/v10/channels/${ALERTS_CHANNEL_ID}/messages`;
    const body = JSON.stringify({ embeds: [embed] });
    if (state.statusMsgId) {
      const r = await fetch(`${base}/${state.statusMsgId}`, { method: "PATCH", headers, body });
      if (r.ok) return;
      state.statusMsgId = undefined;
    }
    const r = await fetch(base, { method: "POST", headers, body });
    if (r.ok) {
      const j = (await r.json()) as { id?: string };
      if (j.id) state.statusMsgId = j.id;
    } else {
      console.error(`[discord-bot] status board POST failed ${r.status}`);
    }
  }

  setInterval(async () => {
    try {
      // Self-report heartbeat — the status page/embed/board reads these rows.
      // Status reflects the real gateway state; if the bot dies the rows go
      // stale and everything shows offline. latencyMs = gateway ping.
      const gwReady = client?.isReady() ?? false;
      const gwStatus = gwReady ? "OPERATIONAL" : "DEGRADED";
      const gwMessage = gwReady ? "Gateway connected + DB polling" : "Gateway disconnected";
      await prisma.$executeRaw`
        INSERT INTO "ServiceStatus" (id, key, label, status, message, "updatedAt")
        VALUES (${randomUUID()}, 'discord-bot', 'Discord Bot', ${gwStatus}::"HealthStatus", ${gwMessage}, NOW())
        ON CONFLICT (key) DO UPDATE
        SET status = ${gwStatus}::"HealthStatus", message = ${gwMessage}, "updatedAt" = NOW()`;
      await prisma.$executeRaw`
        INSERT INTO "ServiceMetric" (id, key, status, "latencyMs", "checkedAt")
        VALUES (${randomUUID()}, 'discord-bot', ${gwStatus}::"HealthStatus", ${client?.ws.ping ?? null}, NOW())`;

      // ---- New signups ----
      const users = await prisma.user.findMany({
        where: { createdAt: { gt: lastUserAt } },
        orderBy: { createdAt: "asc" },
        take: 20,
        select: { id: true, username: true, email: true, createdAt: true },
      });
      for (const u of users) {
        await post({ embeds: [signupEmbed(u)] });
      }
      if (users.length) {
        state.lastUserAt = users[users.length - 1].createdAt.toISOString();
        lastUserAt.setTime(users[users.length - 1].createdAt.getTime());
      }

      // ---- New paid donations → activity channel ----
      // Payment has no updatedAt, so scan a rolling 24h window of donations;
      // the seenPayments set dedupes anything already announced.
      const donations = await prisma.payment.findMany({
        where: {
          status: "paid",
          memo: { startsWith: "Donation" },
          createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
        orderBy: { createdAt: "asc" },
        take: 50,
        select: {
          id: true, amountCents: true, currency: true, provider: true, memo: true, createdAt: true,
          user: { select: { username: true } },
        },
      });
      for (const p of donations) {
        if (seenPayments.has(p.id)) continue;
        seenPayments.add(p.id);
        state.seenPayments.push(p.id);
        await post({ embeds: [donationEmbed(p)] });
      }

      // ---- New support tickets → alerts channel ----
      const tickets = await prisma.$queryRaw<{
        id: string; subject: string; category: string; priority: string; status: string;
        createdAt: Date; username: string;
      }[]>`
        SELECT t.id, t.subject, t.category, t.priority::text AS priority, t.status::text AS status,
               t."createdAt", u.username
        FROM "SupportTicket" t
        JOIN "User" u ON u.id = t."userId"
        WHERE t."createdAt" > ${new Date(state.lastTicketAt)}
        ORDER BY t."createdAt" ASC
        LIMIT 50`;
      for (const t of tickets) {
        await alert({ embeds: [ticketEmbed(t)] });
      }
      if (tickets.length) {
        state.lastTicketAt = tickets[tickets.length - 1].createdAt.toISOString();
      }

      // ---- Failed logins → alerts channel ----
      const failedLogins = await prisma.$queryRaw<{
        id: string; ip: string | null; userAgent: string | null; createdAt: Date;
        username: string | null; email: string | null;
      }[]>`
        SELECT l.id, l.ip, l."userAgent", l."createdAt", u.username, u.email
        FROM "LoginHistory" l
        LEFT JOIN "User" u ON u.id = l."userId"
        WHERE l.success = false AND l."createdAt" > ${new Date(state.lastLoginCheckAt)}
        ORDER BY l."createdAt" ASC
        LIMIT 50`;
      for (const l of failedLogins) {
        await alert({ embeds: [failedLoginEmbed(l)] });
      }
      if (failedLogins.length) {
        state.lastLoginCheckAt = failedLogins[failedLogins.length - 1].createdAt.toISOString();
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
          product: { select: { name: true, type: true, cpuCores: true, cpuThreads: true, memoryMb: true, diskMb: true, bandwidth: true } },
          game: { select: { name: true } },
        },
      });
      for (const o of orders) {
        if (seen.has(o.id)) continue;
        seen.add(o.id);
        state.seenOrders.push(o.id);

        const isPlan = o.product.type === "vps" || o.product.type === "dedicated";

        // VPS/dedicated purchases get a provisioning embed in the activity channel.
        if (isPlan && o.status !== "FAILED") {
          await post({ embeds: [purchaseEmbed({ ...o, orderId: o.id })] });
        }

        // Unusually large purchases also get a heads-up in the alerts channel.
        if (o.status === "PAID" && o.totalCents >= LARGE_ORDER_CENTS) {
          await alert({ embeds: [largeOrderEmbed(o)] });
        }

        if (o.status === "FAILED") {
          await post({ embeds: [orderEmbed(o)] });
        } else if (o.status === "PAID") {
          await post({ embeds: [orderEmbed(o)] });
        } else if (o.status === "PROVISIONED") {
          await post({ embeds: [orderEmbed(o)] });
        }
      }

      // ---- Node status changes → alerts channel ----
      // Effective status matches !status / the status page: a node with no
      // heartbeat in 60s is OFFLINE even if its last report said operational.
      const NODE_STALE_MS = 60_000;
      const [freshNodes, nodeStatRows] = await Promise.all([
        prisma.node.findMany({
          select: { id: true, name: true, status: true, region: true, maintenance: true, lastSeenAt: true },
        }),
        prisma.$queryRaw<{ nodeId: string; status: string; message: string }[]>`
          SELECT "nodeId", status, message FROM "NodeStatus"`,
      ]);
      const nodeStatMap = new Map(nodeStatRows.map((r) => [r.nodeId, r]));
      for (const n of freshNodes) {
        const stat = nodeStatMap.get(n.id);
        const stale = !n.lastSeenAt || Date.now() - n.lastSeenAt.getTime() > NODE_STALE_MS;
        const eff = stale ? "OFFLINE" : n.maintenance ? "MAINTENANCE" : (stat?.status ?? n.status);
        const prev = state.nodeStatus[n.id];
        if (prev !== undefined && prev !== eff) {
          state.nodeSince[n.id] = new Date().toISOString();
          await alert({
            embeds: [nodeAlertEmbed(n.name, n.region, eff, stale ? "No heartbeat" : stat?.message ?? "")],
          });
        }
        state.nodeStatus[n.id] = eff;
      }

      // ---- Service status changes (website/panel/bot) → alerts channel ----
      const freshServices = await prisma.serviceStatus.findMany({
        select: { key: true, label: true, status: true, message: true, updatedAt: true },
      });
      for (const s of freshServices) {
        const stale = Date.now() - new Date(s.updatedAt).getTime() > SVC_STALE_MS;
        const eff = stale ? "OFFLINE" : s.status;
        const prev = state.serviceStatus[s.key];
        if (state.servicesPrimed && prev !== undefined && prev !== eff) {
          state.svcSince[s.key] = new Date().toISOString();
          await alert({
            embeds: [serviceAlertEmbed(s.label, eff, stale ? "No recent check" : s.message)],
          });
        }
        state.serviceStatus[s.key] = eff;
      }

      // ---- Live status board (edited in place every poll) ----
      await refreshStatusBoard().catch((e) => console.error("[discord-bot] status board error:", e));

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

        case "help": {
          const embed = new EmbedBuilder()
            .setTitle("OutbackServers Bot — Commands")
            .setColor(0x5865f2)
            .setDescription("Manage and monitor your game/VPS hosting from Discord.")
            .addFields(
              { name: "`!ping`", value: "Check the bot is alive + latency", inline: true },
              { name: "`!status`", value: "Live status of website, panel, bot and nodes", inline: true },
              { name: "`!orders [n]`", value: "Recent orders (default 5, max 15)", inline: true },
              { name: "`!users`", value: "List all registered users", inline: true },
              { name: "`!help`", value: "Show this message", inline: true },
              ...(OWNER_ID ? [
                { name: "`!update`", value: "Pull latest code and restart (owner only)", inline: true },
                { name: "`!test`", value: "Send sample notifications to both channels (owner only)", inline: true },
              ] : []),
            )
            .setFooter({ text: "OutbackServers" })
            .setTimestamp();
          await msg.reply({ embeds: [embed] });
          break;
        }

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

          // Show every service the monitor/bot reports — website, panel,
          // database, discord-bot, and anything added later.
          const svcOrder = ["website", "panel", "database", "discord-bot"];
          const sortedSvcs = [...svcRows].sort(
            (a, b) => (svcOrder.indexOf(a.key) + 1 || 99) - (svcOrder.indexOf(b.key) + 1 || 99),
          );
          for (const row of sortedSvcs) {
            let status = row.status ?? "OFFLINE";
            let note = row.message ?? "";
            if (row && Date.now() - new Date(row.updatedAt).getTime() > SVC_STALE_MS) {
              status = "OFFLINE";
              note = "No recent check";
            }
            overall = worst(overall, status);
            fields.push({
              name: `${icon(status)} ${row.label ?? row.key}`,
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
          const [count, users] = await Promise.all([
            prisma.user.count(),
            prisma.user.findMany({
              select: { username: true },
              orderBy: { createdAt: "asc" },
              take: 250,
            }),
          ]);
          const embed = new EmbedBuilder()
            .setTitle(`👥 ${count} registered user${count === 1 ? "" : "s"}`)
            .setColor(0x5865f2);
          let chunk = "";
          let idx = 0;
          for (const u of users) {
            const line = `\`${u.username}\`\n`;
            if ((chunk + line).length > 1000) {
              idx++;
              embed.addFields({ name: idx === 1 ? "Users" : "Users (cont.)", value: chunk.trim() });
              chunk = "";
            }
            chunk += line;
          }
          if (chunk) {
            idx++;
            embed.addFields({ name: idx === 1 ? "Users" : "Users (cont.)", value: chunk.trim() });
          }
          if (!users.length) embed.setDescription("No users yet.");
          if (count > users.length) embed.setFooter({ text: `Showing first ${users.length} of ${count}` });
          await msg.reply({ embeds: [embed] });
          break;
        }

        case "test": {
          if (!OWNER_ID || msg.author.id !== OWNER_ID) {
            await reply("⛔ Only the bot owner can run !test.");
            break;
          }
          await reply("🧪 Sending test notifications to both channels…");
          const sampleOrder = {
            name: "test-server", totalCents: 999, currency: "USD", billingPeriod: "month", months: 1,
            status: "PAID", error: null,
            product: { name: "Sample VPS 4GB", type: "vps", cpuCores: 2, cpuThreads: 4, memoryMb: 4096, diskMb: 81920, bandwidth: "1Gbps" },
            user: { username: "testuser" },
          };
          const samplePlanOrder = {
            ...sampleOrder,
            config: { os: "Ubuntu 24.04", ips: "1", region: "us-east", extras: { ram: "0", storage: "0" } },
          };
          // Activity channel samples
          await post({ embeds: [signupEmbed({ username: "testuser", createdAt: new Date() })] });
          await post({ embeds: [donationEmbed({
            amountCents: 2500, currency: "AUD", provider: "stripe",
            memo: "Donation: keep it up!", createdAt: new Date(),
            user: { username: "testuser" },
          })] });
          await post({ embeds: [orderEmbed(sampleOrder)] });
          await post({ embeds: [purchaseEmbed(samplePlanOrder)] });
          // Alerts channel samples
          await alert({ embeds: [nodeAlertEmbed("test-node-01", "us-east", "OFFLINE")] });
          await alert({ embeds: [serviceAlertEmbed("Website", "MAJOR_OUTAGE", "fetch failed")] });
          await msg.channel.send("✅ Test notifications sent — check both channels.");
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
              await msg.channel.send("✅ **Done updating** — restarting now.");
              restart();
            } else {
              await msg.channel.send("✅ **Done** — already up to date.");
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
