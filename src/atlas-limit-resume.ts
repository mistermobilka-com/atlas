/**
 * Atlas layer: automatic resume after the subscription limit.
 *
 * When the plan's window limit stops a turn, the runner writes `.limit-hold.json` into the session dir
 * (container/agent-runner/src/limit-hold.ts): when the window resets and the messages the turn was handling. Every
 * minute this module scans the session dirs:
 *  - the first hold of a window period → one message to the owner's chat (`owner` in atlas.config.json; without
 *    it the notice is only logged), deduped in data/limit-resume-state.json;
 *  - two minutes after the reset → the held messages go back into the same session, on the same route and from the
 *    same sender, headed by one line for the agent; held task runs are run again. One session every 20 s: the
 *    orchestrator first, then the leads, then the owner's personal agents, then everyone else; then one message to
 *    the owner with who was resumed;
 *  - a message resumed 3 times already, or a hold older than 8 days, is dropped and reported.
 * A hold with `"test": true` never messages the owner. Message texts are never logged.
 */
import fs from 'node:fs';
import path from 'node:path';

import { atlasConfig } from './atlas-config.js';
import { defaultChatDeps } from './atlas-dashboard-chat.js';
import { LIMIT_HOLD_FILE, teamSpecs } from './atlas-live.js';
import { polisTitles } from './atlas-models.js';
import { DATA_DIR } from './config.js';
import { getAllAgentGroups } from './db/agent-groups.js';
import { getSession } from './db/sessions.js';
import { log } from './log.js';
import type { InboundMessage } from './mailbox/index.js';
import { makeTaskId } from './modules/scheduling/create.js';
import { requestWake } from './request-wake.js';
import { sessionsBaseDir, withExistingMailboxSession, writeSessionMessage } from './session-manager.js';

export const SCAN_EVERY_MS = 60_000;
export const RESUME_DELAY_MS = 120_000;
export const STAGGER_MS = 20_000;
export const MAX_ATTEMPTS = 3;
export const MAX_HOLD_AGE_MS = 8 * 24 * 60 * 60 * 1000;
const NOTIFIED_KEPT_MS = 10 * 24 * 60 * 60 * 1000;
/** Content field on a re-delivered message: how many times it was resumed, and its first id. */
export const RESUME_FIELD = 'atlasLimitResume';
const PREFIX_START = '[Atlas] Your previous turn was stopped by the subscription limit';
const DONE_FILE = '.limit-hold.done.json';
const DROPPED_FILE = '.limit-hold.dropped.json';
const TAKEN_FILE = '.limit-hold.resuming.json';
const INBOUND_KINDS = ['chat', 'chat-sdk', 'task', 'webhook', 'system'] as const;

const WINDOW_LABELS: Record<string, string> = {
  five_hour: '5 hours',
  seven_day: 'week',
  seven_day_opus: 'week, Opus',
  seven_day_sonnet: 'week, Sonnet',
  seven_day_oauth_apps: 'week, apps',
};

export interface HoldRoute {
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
  inReplyTo: string | null;
  taskRun?: boolean;
  sourceSessionId?: string | null;
  seriesId?: string | null;
}

export interface HoldItem {
  messageId: string;
  kind: string;
  route: HoldRoute;
  sender: string | null;
  text: string;
  content?: string;
  attempts?: number;
}

export interface LimitHold {
  createdAt: number;
  resetsAt: number;
  window?: string;
  attempts?: number;
  items: HoldItem[];
  test?: boolean;
}

export interface FoundHold {
  agentGroupId: string;
  sessionId: string;
  dir: string;
  hold: LimitHold;
}

export interface AgentInfo {
  folder: string;
  name: string;
  /** Project or team title the agent is grouped under in the owner's messages; null = by its own name. */
  group: string | null;
  /** A project lead or a team lead. */
  lead: boolean;
  /** The orchestrator (`agents.orchestrator` in atlas.config.json). */
  orchestrator?: boolean;
  /** One of the owner's personal agents (`agents.personal`). */
  personal?: boolean;
}

/** An inbound row to write back into the session. */
export interface ResumeMessage {
  id: string;
  kind: string;
  timestamp: string;
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  content: string;
  sourceSessionId: string | null;
}

export interface ResumeDeps {
  sessionsDir: string;
  stateFile: string;
  now(): number;
  /** IANA time zone the owner reads times in. */
  timeZone: string;
  sleep(ms: number): Promise<void>;
  agents(): Promise<Map<string, AgentInfo>>;
  /** A plain text to the owner's chat. */
  tell(text: string): Promise<void>;
  deliver(agentGroupId: string, sessionId: string, message: ResumeMessage): Promise<void>;
  /** Run a held task again (the way `ncl tasks run` does). */
  rerunTask(agentGroupId: string, sessionId: string, seriesId: string, content: string | null): Promise<void>;
  wake(sessionId: string): Promise<boolean>;
}

// ── Pure helpers ──

/** HH:MM in the owner's time zone, with the day when it is not the same local day as `now`. */
export function localTime(ms: number, timeZone: string, now?: number): string {
  const hm = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
  if (now === undefined) return hm;
  const day = (t: number) =>
    new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short' }).format(new Date(t));
  return day(ms) === day(now) ? hm : `${hm} on ${day(ms)}`;
}

export function windowLabel(window: string | undefined): string {
  if (!window || window === 'unknown') return 'limit window';
  if (window.startsWith('model:')) return `week, ${window.slice(6)}`;
  return WINDOW_LABELS[window] ?? window;
}

export function limitNotice(window: string | undefined, resetsAt: number, now: number, timeZone: string): string {
  return (
    `⏸ Subscription limit reached (${windowLabel(window)}). ` +
    `Agents pause and resume by themselves at ${localTime(resetsAt, timeZone, now)} (${timeZone}).`
  );
}

export function resumePrefix(stoppedAt: number, timeZone: string): string {
  return (
    `${PREFIX_START} at ${localTime(stoppedAt, timeZone)} (${timeZone}); the limit has reset. ` +
    'Handle this message again, continuing where you stopped.'
  );
}

/** The held text without a resume line from an earlier resume. */
function bareText(text: string): string {
  if (!text.startsWith(PREFIX_START)) return text;
  const cut = text.indexOf('\n');
  return cut < 0 ? '' : text.slice(cut + 1);
}

function parseObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function originalIdOf(item: HoldItem): string {
  const marker = parseObject(item.content)?.[RESUME_FIELD] as { originalId?: unknown } | undefined;
  return typeof marker?.originalId === 'string' && marker.originalId ? marker.originalId : item.messageId;
}

/** The inbound row that hands a held chat / agent message back to the session. */
export function resumeMessage(item: HoldItem, stoppedAt: number, now: number, timeZone: string): ResumeMessage {
  const attempts = (item.attempts ?? 0) + 1;
  const originalId = originalIdOf(item);
  const text = `${resumePrefix(stoppedAt, timeZone)}\n${bareText(item.text)}`;
  const content = parseObject(item.content) ?? { sender: item.sender ?? undefined };
  content.text = text;
  content[RESUME_FIELD] = { attempts, originalId };
  return {
    id: `${originalId}-resume${attempts}`,
    kind: item.kind,
    timestamp: new Date(now).toISOString(),
    platformId: item.route.platformId,
    channelType: item.route.channelType,
    threadId: item.route.threadId,
    content: JSON.stringify(content),
    sourceSessionId: item.route.sourceSessionId ?? null,
  };
}

/** Task content for a re-run, marked with the attempt count; null keeps the series' own content. */
export function resumeTaskContent(item: HoldItem): string | null {
  const content = parseObject(item.content);
  if (!content) return null;
  content[RESUME_FIELD] = { attempts: (item.attempts ?? 0) + 1, originalId: originalIdOf(item) };
  return JSON.stringify(content);
}

/** Resume order: the orchestrator, then project and team leads, then the owner's personal agents, then the rest. */
export function priorityOf(info: AgentInfo | undefined): number {
  if (!info) return 4;
  if (info.orchestrator) return 0;
  if (info.lead) return 1;
  if (info.personal) return 2;
  return 3;
}

export function orderHolds(holds: FoundHold[], agents: Map<string, AgentInfo>): FoundHold[] {
  return [...holds].sort(
    (a, b) =>
      priorityOf(agents.get(a.agentGroupId)) - priorityOf(agents.get(b.agentGroupId)) ||
      a.hold.createdAt - b.hold.createdAt ||
      a.sessionId.localeCompare(b.sessionId),
  );
}

/** "Website ×4, Orchestrator, Research": agents grouped by their project or team. */
export function groupNames(agentIds: string[], agents: Map<string, AgentInfo>): string {
  const counts = new Map<string, number>();
  for (const id of agentIds) {
    const info = agents.get(id);
    const label = info?.group ?? info?.name ?? id;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([label, n]) => (n > 1 ? `${label} ×${n}` : label))
    .join(', ');
}

// ── Files ──

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  fs.renameSync(tmp, file);
}

function validHold(value: LimitHold | null): value is LimitHold {
  return !!value && Array.isArray(value.items) && typeof value.resetsAt === 'number';
}

/** Every pending hold under the sessions dir (`<agent>/<session>/.limit-hold.json`). */
export function findHolds(sessionsDir: string): FoundHold[] {
  const out: FoundHold[] = [];
  let agentDirs: string[];
  try {
    agentDirs = fs.readdirSync(sessionsDir);
  } catch {
    return out;
  }
  for (const agentGroupId of agentDirs) {
    if (agentGroupId.startsWith('.')) continue;
    let sessions: string[];
    try {
      sessions = fs.readdirSync(path.join(sessionsDir, agentGroupId));
    } catch {
      continue;
    }
    for (const sessionId of sessions) {
      if (sessionId.startsWith('.')) continue;
      const dir = path.join(sessionsDir, agentGroupId, sessionId);
      const file = path.join(dir, LIMIT_HOLD_FILE);
      if (!fs.existsSync(file)) continue;
      const hold = readJson<LimitHold>(file);
      if (!validHold(hold)) {
        log.warn('Limit resume: unreadable hold skipped', { agentGroupId, sessionId });
        continue;
      }
      out.push({ agentGroupId, sessionId, dir, hold });
    }
  }
  return out;
}

interface ResumeState {
  notified: Record<string, number>;
}

function readState(file: string): ResumeState {
  const state = readJson<ResumeState>(file);
  return state && typeof state.notified === 'object' && state.notified ? state : { notified: {} };
}

/** Put items that were not handed back into the hold again, next to anything the runner held meanwhile. */
function restore(dir: string, taken: LimitHold, items: HoldItem[]): void {
  if (items.length === 0) return;
  const file = path.join(dir, LIMIT_HOLD_FILE);
  const current = readJson<LimitHold>(file);
  const merged: LimitHold = validHold(current) ? current : { ...taken, items: [] };
  for (const item of items) if (!merged.items.some((i) => i.messageId === item.messageId)) merged.items.push(item);
  writeJson(file, merged);
}

// ── One scan ──

export interface ScanResult {
  notified: number;
  resumed: string[];
  dropped: number;
}

let busy = false;

/**
 * One pass: notify about new limit periods, drop holds too old, and resume the holds whose window reset two minutes
 * ago (one session every STAGGER_MS, leads first). Never throws.
 */
export async function scanOnce(deps: ResumeDeps): Promise<ScanResult> {
  const result: ScanResult = { notified: 0, resumed: [], dropped: 0 };
  if (busy) return result;
  busy = true;
  try {
    const holds = findHolds(deps.sessionsDir);
    if (holds.length === 0) return result;
    const now = deps.now();
    const agents = await deps.agents();
    const report = holds.filter((h) => !h.hold.test);

    // 1. One message per window period.
    const state = readState(deps.stateFile);
    let stateChanged = false;
    for (const [key, at] of Object.entries(state.notified)) {
      if (now - at > NOTIFIED_KEPT_MS) {
        delete state.notified[key];
        stateChanged = true;
      }
    }
    for (const h of report) {
      if (h.hold.resetsAt + RESUME_DELAY_MS <= now) continue; // Already due: the resume message says enough.
      const key = `${h.hold.window ?? 'unknown'}:${Math.round(h.hold.resetsAt / 60_000)}`;
      if (state.notified[key]) continue;
      state.notified[key] = now;
      stateChanged = true;
      try {
        await deps.tell(limitNotice(h.hold.window, h.hold.resetsAt, now, deps.timeZone));
        result.notified++;
      } catch (err) {
        log.warn('Limit resume: owner notice failed', { err });
      }
    }
    if (stateChanged) {
      try {
        writeJson(deps.stateFile, state);
      } catch (err) {
        log.warn('Limit resume: state not saved', { err });
      }
    }

    // 2. Holds too old are dropped; due holds are resumed in order.
    const droppedAgents: string[] = [];
    let droppedOwnerVisible = 0;
    const due: FoundHold[] = [];
    for (const h of holds) {
      if (now - h.hold.createdAt > MAX_HOLD_AGE_MS) {
        try {
          fs.renameSync(path.join(h.dir, LIMIT_HOLD_FILE), path.join(h.dir, DROPPED_FILE));
        } catch (err) {
          log.warn('Limit resume: old hold not renamed', { sessionId: h.sessionId, err });
          continue;
        }
        log.warn('Limit resume: hold older than 8 days dropped', {
          agentGroupId: h.agentGroupId,
          sessionId: h.sessionId,
          items: h.hold.items.length,
        });
        result.dropped += h.hold.items.length;
        if (!h.hold.test) {
          droppedAgents.push(h.agentGroupId);
          droppedOwnerVisible += h.hold.items.length;
        }
      } else if (now >= h.hold.resetsAt + RESUME_DELAY_MS) {
        due.push(h);
      }
    }

    const resumedVisible: string[] = [];
    let first = true;
    for (const h of orderHolds(due, agents)) {
      if (!first) await deps.sleep(STAGGER_MS);
      first = false;
      const outcome = await resumeSession(h, deps);
      result.dropped += outcome.dropped;
      if (outcome.resumed > 0) {
        result.resumed.push(h.agentGroupId);
        if (!h.hold.test && !resumedVisible.includes(h.agentGroupId)) resumedVisible.push(h.agentGroupId);
      }
      if (outcome.dropped > 0 && !h.hold.test) {
        droppedAgents.push(h.agentGroupId);
        droppedOwnerVisible += outcome.dropped;
      }
    }

    // 3. What happened, to the owner.
    try {
      if (resumedVisible.length > 0) {
        await deps.tell(
          `▶ Limit reset: ${resumedVisible.length} agent${resumedVisible.length === 1 ? '' : 's'} resumed ` +
            `(${groupNames(resumedVisible, agents)}).`,
        );
      }
      if (droppedOwnerVisible > 0) {
        await deps.tell(
          `⚠ Limit resume: ${droppedOwnerVisible} held message${droppedOwnerVisible === 1 ? '' : 's'} dropped ` +
            `(${groupNames([...new Set(droppedAgents)], agents)}): resumed ${MAX_ATTEMPTS} times already ` +
            'or held longer than 8 days.',
        );
      }
    } catch (err) {
      log.warn('Limit resume: owner report failed', { err });
    }
    return result;
  } catch (err) {
    log.error('Limit resume: scan failed', { err });
    return result;
  } finally {
    busy = false;
  }
}

/** Hand one session's held messages back to it and wake it. */
async function resumeSession(h: FoundHold, deps: ResumeDeps): Promise<{ resumed: number; dropped: number }> {
  const taken = path.join(h.dir, TAKEN_FILE);
  // Take the hold first: anything the runner holds from now on goes into a fresh file.
  try {
    fs.renameSync(path.join(h.dir, LIMIT_HOLD_FILE), taken);
  } catch (err) {
    log.warn('Limit resume: hold could not be taken', { sessionId: h.sessionId, err });
    return { resumed: 0, dropped: 0 };
  }
  const hold = readJson<LimitHold>(taken);
  if (!validHold(hold)) {
    log.warn('Limit resume: taken hold unreadable', { sessionId: h.sessionId });
    return { resumed: 0, dropped: 0 };
  }
  const now = deps.now();
  let resumed = 0;
  let dropped = 0;
  const seen = new Set<string>();
  const pending = [...hold.items];
  try {
    while (pending.length > 0) {
      const item = pending[0];
      if (seen.has(item.messageId)) {
        pending.shift();
        continue;
      }
      seen.add(item.messageId);
      if ((item.attempts ?? 0) >= MAX_ATTEMPTS) {
        dropped++;
        log.warn('Limit resume: message resumed too often, dropped', {
          sessionId: h.sessionId,
          messageId: item.messageId,
        });
      } else if (item.route.taskRun || item.kind === 'task') {
        await deps.rerunTask(
          h.agentGroupId,
          h.sessionId,
          item.route.seriesId ?? item.messageId,
          resumeTaskContent(item),
        );
        resumed++;
      } else {
        await deps.deliver(h.agentGroupId, h.sessionId, resumeMessage(item, hold.createdAt, now, deps.timeZone));
        resumed++;
      }
      pending.shift();
    }
  } catch (err) {
    log.error('Limit resume: re-delivery failed; the rest stays held', { sessionId: h.sessionId, err });
    restore(h.dir, hold, pending);
  }
  try {
    fs.renameSync(taken, path.join(h.dir, DONE_FILE));
  } catch (err) {
    log.warn('Limit resume: finished hold not renamed', { sessionId: h.sessionId, err });
  }
  if (resumed > 0) {
    const woke = await deps.wake(h.sessionId).catch(() => false);
    log.info('Limit resume: session resumed', {
      agentGroupId: h.agentGroupId,
      sessionId: h.sessionId,
      messages: resumed,
      dropped,
      woke,
      test: hold.test === true,
    });
  }
  return { resumed, dropped };
}

// ── The real host ──

async function agentInfos(): Promise<Map<string, AgentInfo>> {
  const config = atlasConfig();
  const titles = polisTitles();
  const codes = [...titles.keys()].sort((a, b) => b.length - a.length);
  const teams = teamSpecs();
  const out = new Map<string, AgentInfo>();
  for (const g of await getAllAgentGroups()) {
    const code = codes.find((c) => g.folder.startsWith(`${c}-`));
    const team = teams.find((t) => t.lead === g.folder || t.members.includes(g.folder));
    out.set(g.id, {
      folder: g.folder,
      name: g.name.replace(/\s*·.*$/, ''),
      group: code ? (titles.get(code) ?? code) : (team?.team ?? null),
      lead: (!!code && g.folder.endsWith('-archon')) || teams.some((t) => t.lead === g.folder),
      orchestrator: g.folder === config.agents.orchestrator,
      personal: config.agents.personal.includes(g.folder),
    });
  }
  return out;
}

export function defaultResumeDeps(dataDir: string = DATA_DIR): ResumeDeps {
  const chat = defaultChatDeps(dataDir);
  return {
    sessionsDir: sessionsBaseDir(),
    stateFile: path.join(dataDir, 'limit-resume-state.json'),
    now: () => Date.now(),
    get timeZone() {
      return atlasConfig().timezone;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    agents: agentInfos,
    async tell(text) {
      const owner = await chat.ownerChat();
      if (!owner) {
        // No owner chat configured: the notice stays in the log.
        log.info('Limit resume notice (no owner chat configured)', { text });
        return;
      }
      await chat.tell(owner, text);
    },
    async deliver(agentGroupId, sessionId, message) {
      const kind = (INBOUND_KINDS as readonly string[]).includes(message.kind)
        ? (message.kind as InboundMessage['kind'])
        : 'chat';
      await writeSessionMessage(agentGroupId, sessionId, { ...message, kind, trigger: true });
    },
    async rerunTask(agentGroupId, sessionId, seriesId, content) {
      // As `ncl tasks run`: a fresh one-off occurrence of the series, due now, never re-armed.
      const done = await withExistingMailboxSession(agentGroupId, sessionId, async (mailbox) => {
        const current = mailbox.getTask(seriesId);
        const body = content ?? current?.content;
        if (!body) return false;
        await mailbox.insertTask({
          id: makeTaskId(`${seriesId}-run`),
          seriesId,
          processAfter: new Date().toISOString(),
          recurrence: null,
          content: body,
        });
        return true;
      });
      if (!done) throw new Error(`task ${seriesId} could not be run again`);
    },
    async wake(sessionId) {
      const session = await getSession(sessionId);
      return session ? requestWake(session, 'due-message') : false;
    },
  };
}

let timer: NodeJS.Timeout | null = null;

/** Scan for limit holds every minute. */
export function startLimitResume(deps?: ResumeDeps): void {
  if (timer || process.env.VITEST) return;
  const live = deps ?? defaultResumeDeps();
  timer = setInterval(() => void scanOnce(live), SCAN_EVERY_MS);
  timer.unref();
  log.info('Limit resume watcher started');
}

export function stopLimitResume(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
