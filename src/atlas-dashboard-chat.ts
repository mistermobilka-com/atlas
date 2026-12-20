/**
 * Atlas layer: chat with the leads from the dashboard.
 *
 * The host listens on a Unix socket, data/dashboard-chat.sock (mode 0600, so only the host's user reaches it: the
 * dashboard web server proxies to it after its own owner checks). One JSON request line per connection, one JSON
 * response line back:
 *
 *   {"op":"state"}                              → the agent the owner's chat is wired to, the leads, plan limits
 *   {"op":"history","agent":id,"limit":n}       → the owner ↔ agent messages of that chat, plus context fill
 *   {"op":"compact","agent":id}                 → compact that agent's context now (atlas-compact.ts)
 *   {"op":"send","agent":id,"text":str}         → switch the owner's chat to the agent if needed, echo the text into
 *                                                 that chat, then route it as the owner's own message
 *
 * The dashboard never gets a channel of its own: everything goes through the owner's own chat with the bot
 * (atlas.config.json `owner`), so the agent answers there as usual and the reply shows up in the history. Without
 * an owner chat in the config, `state`, `history` and `send` answer 503 and live.json marks no agent as a lead, so
 * the page shows no chat. Message texts are never logged.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import Database from 'better-sqlite3';

import { compactAgent, type CompactResult } from './atlas-compact.js';
import { contextLimitFor } from './atlas-compact-window.js';
import { atlasConfig } from './atlas-config.js';
import { agentContext, isLeadFolder, teamSpecs } from './atlas-live.js';
import { CONTEXT_WINDOW } from './atlas-live-transcripts.js';
import { keyedAgents } from './atlas-models.js';
import { findOwnerChat, switchOwnerChat, type OwnerChat } from './atlas-owner-chat.js';
import type { InboundEvent } from './channels/adapter.js';
import { DATA_DIR } from './config.js';
import { getAllAgentGroups } from './db/agent-groups.js';
import { getMessagingGroupAgents } from './db/messaging-groups.js';
import { getSessionsByAgentGroup } from './db/sessions.js';
import { getDeliveryAdapter } from './delivery.js';
import { log } from './log.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { routeInbound } from './router.js';

export type { OwnerChat } from './atlas-owner-chat.js';

export const TEXT_MAX = 4000;
const HISTORY_DEFAULT = 60;
const HISTORY_MAX = 200;
const REQUEST_MAX_BYTES = 64 * 1024;
const CONNECTION_TIMEOUT_MS = 15_000;
/** Host plan figures (data/plan-usage.json) older than this are ignored. */
const PLAN_FRESH_MS = 15 * 60 * 1000;
const ECHO_PREFIX = '🖥 You (dashboard): ';
const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5 hours',
  seven_day: 'Week',
  seven_day_opus: 'Week Opus',
  seven_day_sonnet: 'Week Sonnet',
  seven_day_oauth_apps: 'Week, apps',
  overage: 'Over the limit',
};

/** One plan limit window as the agents (or the host's own login) last reported it. */
export interface LimitWindow {
  type: string;
  status: string | null;
  utilization: number | null;
  resetsAt: number | null;
  updatedAt: number;
}

export interface Lead {
  id: string;
  name: string;
  key: string;
}

export interface MailRow {
  id: string;
  timestamp: string;
  kind: string;
  platform_id: string | null;
  channel_type: string | null;
  content: string;
}

export interface ChatMessage {
  id: string;
  t: number;
  from: 'owner' | 'agent';
  text: string;
}

export interface ChatDeps {
  ownerChat(): Promise<OwnerChat | null>;
  leads(): Promise<Lead[]>;
  currentAgent(chat: OwnerChat): Promise<string | null>;
  /** Move the owner's chat to the lead; returns the notices to show. */
  switchTo(chat: OwnerChat, lead: Lead): Promise<string[]>;
  /** Send a plain text into the owner's chat. */
  tell(chat: OwnerChat, text: string): Promise<void>;
  route(event: InboundEvent): Promise<void>;
  /** The owner chat rows of an agent's sessions: inbound, outbound and the ids of delivered outbound rows. */
  mail(
    agentId: string,
    chat: OwnerChat,
    limit: number,
  ): Promise<{ inbound: MailRow[]; outbound: MailRow[]; delivered: Set<string> }>;
  limits(): LimitWindow[];
  context(agentId: string): { used: number; value: number } | null;
  /** Tokens the agent's context may hold before it compacts (the ring's full mark). */
  contextLimit?(agentId: string): number;
  /** Compact the agent's context now. */
  compact?(agentId: string): Promise<CompactResult>;
  /** Told the owner's own words sent from the dashboard (optional hook for other layers). */
  onOwnerText?(text: string): void;
}

export type ChatResponse = { ok: true; [key: string]: unknown } | { ok: false; error: string; status: number };

function fail(status: number, error: string): ChatResponse {
  return { ok: false, status, error };
}

const INTERNAL = /<internal>[\s\S]*?(?:<\/internal>|$)/gi;

/** Text without the agent's `<internal>` notes. */
export function stripInternal(text: string): string {
  return text.replace(INTERNAL, '').trim();
}

function timeOf(value: string): number {
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(value) ? `${value.replace(' ', 'T')}Z` : value;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function textOf(content: string): string {
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    const text = typeof parsed.text === 'string' ? parsed.text : '';
    if (text.trim()) return text;
    let attachments: unknown = parsed.attachments;
    if (typeof attachments === 'string') {
      try {
        attachments = JSON.parse(attachments);
      } catch {
        attachments = null;
      }
    }
    const files = parsed.files;
    if ((Array.isArray(attachments) && attachments.length > 0) || (Array.isArray(files) && files.length > 0)) {
      return '[attachment]';
    }
    return '';
  } catch {
    return '';
  }
}

/**
 * The conversation of one agent with the owner in his own chat: his messages that came in from that chat, and the
 * agent's messages that were delivered to it. Oldest first, at most `limit`, internal notes removed.
 */
export function conversation(
  inbound: MailRow[],
  outbound: MailRow[],
  delivered: Set<string>,
  chat: { channel: string; platformId: string },
  limit: number,
): ChatMessage[] {
  const out: ChatMessage[] = [];
  const mine = (r: MailRow) => r.channel_type === chat.channel && r.platform_id === chat.platformId;
  for (const r of inbound) {
    if (!mine(r) || (r.kind !== 'chat' && r.kind !== 'chat-sdk')) continue;
    const text = stripInternal(textOf(r.content));
    if (text) out.push({ id: `in:${r.id}`, t: timeOf(r.timestamp), from: 'owner', text });
  }
  for (const r of outbound) {
    if (!mine(r) || !delivered.has(r.id) || r.kind === 'system') continue;
    const text = stripInternal(textOf(r.content));
    if (text) out.push({ id: `out:${r.id}`, t: timeOf(r.timestamp), from: 'agent', text });
  }
  out.sort((a, b) => a.t - b.t || a.id.localeCompare(b.id));
  return out.slice(-limit);
}

/** Limit windows with a known percentage, as the dashboard shows them. */
export function limitRows(
  limits: LimitWindow[],
  now: number = Date.now(),
): { label: string; pct: number; resetsAt: number | null }[] {
  return (
    limits
      .filter((w) => typeof w.utilization === 'number')
      // Only the plan windows the owner knows (5 hours, week, per-model week), and none that already reset.
      .filter((w) => w.type in WINDOW_LABELS || w.type.startsWith('model:'))
      .filter((w) => w.resetsAt === null || w.resetsAt > now)
      .map((w) => ({
        label: WINDOW_LABELS[w.type] ?? `Week ${w.type.slice(6)}`,
        pct: Math.round((w.utilization as number) * 100),
        resetsAt: w.resetsAt,
      }))
  );
}

function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The newest report of each plan limit window: from the agents' sessions (`.rate-limit.json`, written next to the
 * heartbeat when the agent runner keeps it) and, when fresh, from data/plan-usage.json (the host's own login), which
 * wins. Either may be missing; then there are no limits to show.
 */
export function readLimits(dataDir: string = DATA_DIR, now: number = Date.now()): LimitWindow[] {
  const newest = new Map<string, LimitWindow>();
  const sessions = path.join(dataDir, 'v2-sessions');
  for (const group of list(sessions)) {
    for (const session of list(path.join(sessions, group))) {
      let parsed: { windows?: Record<string, Record<string, unknown>> };
      try {
        parsed = JSON.parse(fs.readFileSync(path.join(sessions, group, session, '.rate-limit.json'), 'utf8'));
      } catch {
        continue;
      }
      for (const [type, w] of Object.entries(parsed.windows ?? {})) {
        const updatedAt = Date.parse(String(w?.updatedAt));
        if (Number.isNaN(updatedAt)) continue;
        const prior = newest.get(type);
        if (prior && prior.updatedAt >= updatedAt) continue;
        newest.set(type, {
          type,
          status: typeof w.status === 'string' ? w.status : null,
          utilization: typeof w.utilization === 'number' ? w.utilization : null,
          resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : null,
          updatedAt,
        });
      }
    }
  }
  try {
    const plan = JSON.parse(fs.readFileSync(path.join(dataDir, 'plan-usage.json'), 'utf8')) as {
      checkedAt?: number;
      windows?: Record<string, { utilization?: unknown; resetsAt?: unknown }>;
    };
    if (typeof plan.checkedAt === 'number' && now - plan.checkedAt < PLAN_FRESH_MS) {
      for (const [type, w] of Object.entries(plan.windows ?? {})) {
        if (typeof w?.utilization !== 'number') continue;
        const prior = newest.get(type);
        newest.set(type, {
          type,
          status: prior?.status ?? 'allowed',
          utilization: w.utilization,
          resetsAt: typeof w.resetsAt === 'number' ? w.resetsAt : (prior?.resetsAt ?? null),
          updatedAt: plan.checkedAt,
        });
      }
    }
  } catch {
    // No host plan figures.
  }
  const order = Object.keys(WINDOW_LABELS);
  const rank = (type: string) => (order.includes(type) ? order.indexOf(type) : order.length);
  return [...newest.values()].sort((a, b) => rank(a.type) - rank(b.type) || a.type.localeCompare(b.type));
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Handle one request. Never throws: errors come back as `{ok:false}`. */
export async function handleChatRequest(req: unknown, deps: ChatDeps): Promise<ChatResponse> {
  if (!req || typeof req !== 'object' || Array.isArray(req)) return fail(400, 'bad request');
  const r = req as Record<string, unknown>;
  try {
    switch (r.op) {
      case 'state':
        return await state(deps);
      case 'history':
        return await history(r, deps);
      case 'send':
        return await send(r, deps);
      case 'compact': {
        const agent = str(r.agent);
        if (!agent || !deps.compact) return fail(400, 'bad agent');
        const done = await deps.compact(agent);
        return done.ok ? { ok: true, agent, sessionId: done.sessionId } : fail(409, done.error);
      }
      default:
        return fail(400, 'unknown op');
    }
  } catch (err) {
    log.error('Dashboard chat request failed', { op: typeof r.op === 'string' ? r.op : null, err });
    return fail(500, 'internal error');
  }
}

async function state(deps: ChatDeps): Promise<ChatResponse> {
  const chat = await deps.ownerChat();
  if (!chat) return fail(503, 'owner chat not configured');
  return {
    ok: true,
    channel: chat.channel,
    current: await deps.currentAgent(chat),
    leads: await deps.leads(),
    limits: limitRows(deps.limits()),
  };
}

async function history(r: Record<string, unknown>, deps: ChatDeps): Promise<ChatResponse> {
  const agent = str(r.agent);
  if (!agent) return fail(400, 'agent is required');
  const leads = await deps.leads();
  if (!leads.some((l) => l.id === agent)) return fail(400, 'not a lead');
  const raw = Number(r.limit ?? HISTORY_DEFAULT);
  const limit = Number.isFinite(raw) && raw > 0 ? Math.min(HISTORY_MAX, Math.floor(raw)) : HISTORY_DEFAULT;
  const chat = await deps.ownerChat();
  if (!chat) return fail(503, 'owner chat not configured');
  const { inbound, outbound, delivered } = await deps.mail(agent, chat, limit * 3);
  const reading = deps.context(agent);
  const window = deps.contextLimit ? deps.contextLimit(agent) : CONTEXT_WINDOW;
  return {
    ok: true,
    agent,
    current: (await deps.currentAgent(chat)) === agent,
    messages: conversation(inbound, outbound, delivered, chat, limit),
    context: {
      used: reading ? reading.used : null,
      window,
      share: reading ? Math.min(1, reading.used / window) : null,
    },
  };
}

async function send(r: Record<string, unknown>, deps: ChatDeps): Promise<ChatResponse> {
  const agent = str(r.agent);
  if (!agent) return fail(400, 'agent is required');
  if (typeof r.text !== 'string') return fail(400, 'text is required');
  const text = r.text;
  if (!text.trim() || text.length > TEXT_MAX) return fail(400, `text must be 1..${TEXT_MAX} characters`);
  const lead = (await deps.leads()).find((l) => l.id === agent);
  if (!lead) return fail(400, 'not a lead');
  const chat = await deps.ownerChat();
  if (!chat) return fail(503, 'owner chat not configured');

  let switched = false;
  let notice: string | null = null;
  if ((await deps.currentAgent(chat)) !== agent) {
    const replies = await deps.switchTo(chat, lead);
    notice = replies.join('\n').trim() || null;
    if (notice) await deps.tell(chat, notice);
    if ((await deps.currentAgent(chat)) !== agent) return fail(409, 'could not switch the chat to this agent');
    switched = true;
  }

  await deps.tell(chat, `${ECHO_PREFIX}${text}`);
  deps.onOwnerText?.(text);
  const now = new Date();
  // Shaped like a chat-sdk message from the owner: the permissions module takes a namespaced senderId as the
  // user id as it is, so the message counts as the owner's own.
  await deps.route({
    channelType: chat.channel,
    instance: chat.instance,
    platformId: chat.platformId,
    threadId: null,
    message: {
      id: `dash-${now.getTime()}-${randomUUID().slice(0, 8)}`,
      kind: 'chat-sdk',
      timestamp: now.toISOString(),
      isMention: true,
      isGroup: false,
      content: JSON.stringify({
        text,
        sender: chat.name ?? 'Owner',
        senderId: chat.userId,
        senderName: chat.name ?? 'Owner',
        author: { userId: chat.userId, fullName: chat.name ?? 'Owner', isBot: false, isMe: false },
        attachments: [],
        isMention: true,
        source: 'dashboard',
      }),
    },
  });
  log.info('Dashboard chat message routed', { agent, switched, chars: text.length });
  return { ok: true, switched, notice };
}

// ── Default dependencies (the real host) ──

/** Rows of a session mailbox file, read-only; none when the file does not exist yet. */
function query<T>(file: string, sql: string, ...params: unknown[]): T[] {
  if (!fs.existsSync(file)) return [];
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    db.pragma('busy_timeout = 5000');
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const COLUMNS = 'id, timestamp, kind, platform_id, channel_type, content';

/**
 * The agents the owner may chat with: personal agents, the orchestrator, team leads and project leads that run on
 * the subscription (see isLeadFolder in atlas-live.ts). `key` is the agent's folder.
 */
export async function defaultLeads(dataDir: string = DATA_DIR): Promise<Lead[]> {
  const config = atlasConfig();
  const groups = await getAllAgentGroups();
  const keyed = keyedAgents(dataDir, config.agents.apiKey, new Map(groups.map((g) => [g.id, g.folder])));
  const teamLeads = new Set(teamSpecs().map((t) => t.lead));
  return groups
    .filter((g) => !keyed.has(g.id) && !config.agents.people.includes(g.folder))
    .filter((g) => isLeadFolder(g.folder, teamLeads, config.agents))
    .map((g) => ({ id: g.id, name: g.name, key: g.folder }))
    .sort((a, b) => a.key.localeCompare(b.key, 'en'));
}

export function defaultChatDeps(dataDir: string = DATA_DIR): ChatDeps {
  return {
    ownerChat: () => findOwnerChat(),
    leads: () => defaultLeads(dataDir),
    async currentAgent(chat) {
      const wirings = await getMessagingGroupAgents(chat.mgId);
      return wirings.length === 1 ? wirings[0].agent_group_id : null;
    },
    switchTo: (chat, lead) => switchOwnerChat(chat, lead, dataDir),
    async tell(chat, text) {
      const adapter = getDeliveryAdapter();
      if (!adapter) throw new Error('delivery adapter not ready');
      await adapter.deliver(
        chat.channel,
        chat.platformId,
        null,
        'chat',
        JSON.stringify({ text }),
        undefined,
        chat.instance,
      );
    },
    route: routeInbound,
    async mail(agentId, chat, limit) {
      const inbound: MailRow[] = [];
      const outbound: MailRow[] = [];
      const delivered = new Set<string>();
      const where = 'channel_type = ? AND platform_id = ?';
      for (const session of await getSessionsByAgentGroup(agentId)) {
        const inFile = inboundDbPath(agentId, session.id);
        try {
          inbound.push(
            ...query<MailRow>(
              inFile,
              `SELECT ${COLUMNS} FROM messages_in WHERE ${where} ORDER BY seq DESC LIMIT ?`,
              chat.channel,
              chat.platformId,
              limit,
            ),
          );
          for (const row of query<{ id: string }>(
            inFile,
            "SELECT message_out_id AS id FROM delivered WHERE status = 'delivered'",
          )) {
            delivered.add(row.id);
          }
          outbound.push(
            ...query<MailRow>(
              outboundDbPath(agentId, session.id),
              `SELECT ${COLUMNS} FROM messages_out WHERE ${where} ORDER BY seq DESC LIMIT ?`,
              chat.channel,
              chat.platformId,
              limit,
            ),
          );
        } catch (err) {
          log.warn('Dashboard chat: a session mailbox could not be read', { agentId, sessionId: session.id, err });
        }
      }
      return { inbound, outbound, delivered };
    },
    limits: () => readLimits(dataDir),
    context: (agentId) => agentContext(agentId),
    contextLimit: (agentId) => contextLimitFor(agentId),
    compact: (agentId) => compactAgent(agentId, 'manual'),
  };
}

// ── Socket ──

let server: net.Server | null = null;

export function chatSocketPath(dataDir: string = DATA_DIR): string {
  return path.join(dataDir, 'dashboard-chat.sock');
}

/** Serve the dashboard chat socket (data/dashboard-chat.sock, mode 0600). */
export async function startDashboardChat(
  dataDir: string = DATA_DIR,
  deps: ChatDeps = defaultChatDeps(dataDir),
): Promise<void> {
  if (server) return;
  const sock = chatSocketPath(dataDir);
  try {
    fs.unlinkSync(sock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn('Dashboard chat: stale socket not removed', { err });
  }
  const srv = net.createServer((socket) => {
    socket.setTimeout(CONNECTION_TIMEOUT_MS, () => socket.destroy());
    let buf = '';
    let done = false;
    const answer = (body: ChatResponse) => {
      if (done) return;
      done = true;
      socket.end(`${JSON.stringify(body)}\n`);
    };
    socket.on('data', (chunk) => {
      if (done) return;
      buf += chunk.toString('utf8');
      if (Buffer.byteLength(buf) > REQUEST_MAX_BYTES) {
        answer(fail(413, 'request too large'));
        return;
      }
      const cut = buf.indexOf('\n');
      if (cut < 0) return;
      let req: unknown;
      try {
        req = JSON.parse(buf.slice(0, cut));
      } catch {
        answer(fail(400, 'bad json'));
        return;
      }
      void handleChatRequest(req, deps).then(answer);
    });
    socket.on('error', (err) => log.debug('Dashboard chat socket client error', { err }));
  });
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(sock, () => {
      srv.off('error', reject);
      resolve();
    });
  });
  fs.chmodSync(sock, 0o600);
  server = srv;
  log.info('Dashboard chat socket listening', { sock });
}

export async function stopDashboardChat(): Promise<void> {
  const srv = server;
  server = null;
  if (srv) await new Promise<void>((resolve) => srv.close(() => resolve()));
}
