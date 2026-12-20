/**
 * Atlas layer: live state of the agents for the dashboard.
 *
 * Once a second the host writes data/dashboard/live.json: every agent with its model, project, role and what it is
 * doing right now, the threads between agents (who may write to whom), and the last messages that went from one
 * agent to another or between an agent and the owner. Only who, to whom and when: no message text ever goes here.
 * The page in deploy/dashboard/ reads the file through a small web server (deploy/dashboard/atlas-dashboard-web),
 * bound to loopback or a Tailscale address (atlas.config.json `dashboard.bind`).
 *
 * Roles come from neutral conventions plus the config (`agents` in atlas.config.json):
 * - `personal`: folders in `agents.personal`; `manager`: the folder `agents.orchestrator` (default `orchestrator`);
 *   `people`: folders in `agents.people`;
 * - `lead` / `member`: the lead and member folders of the team templates (deploy/team-templates/*.json);
 * - `archon` / `helper`: a project agent, folder `<project code>-<role>` for a code in deploy/polis-templates;
 *   the project lead's folder is `<code>-archon`;
 * - anything else is a `member`.
 */
import fs from 'node:fs';
import path from 'node:path';

import { atlasConfig, type AtlasConfig } from './atlas-config.js';
import { keyedAgents, modelLabel, polisTitles } from './atlas-models.js';
import { DATA_DIR } from './config.js';
import { getContainerStartedAtMs, isContainerRunning } from './container-runner.js';
import { getAllAgentGroups } from './db/agent-groups.js';
import { getAllContainerConfigs } from './db/container-configs.js';
import { getMessagingGroup, getMessagingGroupByPlatform } from './db/messaging-groups.js';
import { getActiveSessions, getSession } from './db/sessions.js';
import { TranscriptTail, type ContextReading } from './atlas-live-transcripts.js';
import { contextLimitFor } from './atlas-compact-window.js';
import { isAtlasPaused, PAUSE_FILE } from './atlas-pause.js';
import { log } from './log.js';
import { getDestinations } from './modules/agent-to-agent/db/agent-destinations.js';
import { addWorkStatusObserver } from './modules/typing/index.js';
import { heartbeatPath, sessionDir, withExistingMailboxSession } from './session-manager.js';

export type LiveState = 'sleep' | 'start' | 'idle' | 'think' | 'plan' | 'tool' | 'reply' | 'paused' | 'error';
export type LiveRole = 'owner' | 'personal' | 'manager' | 'people' | 'lead' | 'member' | 'archon' | 'helper';

export interface LiveAgent {
  id: string;
  name: string;
  project: string | null;
  model: string | null;
  role: LiveRole;
  state: LiveState;
  tool: string | null;
  effort?: string | null;
  billing?: 'subscription' | 'api';
  /** How full the agent's context is, 0..1 of its compact limit (contextLimit). */
  context?: number | null;
  /** Tokens in the context on the agent's latest answer. */
  contextUsed?: number | null;
  /** Tokens the context may hold before Claude Code compacts it. */
  contextLimit?: number | null;
  /** Until when the agent's prompt cache stays warm, epoch ms; null when there is none. */
  cacheUntil?: number | null;
  toolStartedAt?: number | null;
  /** Agent group folder; null for the owner node. */
  folder: string | null;
  /** The owner may chat with it: a subscription agent that is a personal agent, the orchestrator, a team lead or a
   * project lead, and the owner's chat is configured (atlas.config.json `owner`). */
  lead: boolean;
  /** Id of the cluster (polis or team) the agent belongs to. */
  cluster: string | null;
  /** Held by the subscription limit (state `paused`): when the window resets, epoch ms. */
  pausedUntil?: number | null;
}

/** A polis or a team, drawn as one box with a single entry thread. */
export interface LiveCluster {
  id: string;
  kind: 'polis' | 'team';
  title: string;
  lead: string;
  members: string[];
  /** The agent outside the cluster the entry thread comes from (the orchestrator). */
  entry: string | null;
  paused: boolean;
}

export interface TeamSpec {
  team: string;
  lead: string;
  members: string[];
}

/** One line of data/dashboard/history-YYYY-MM-DD.jsonl (UTC day). */
export type HistoryEvent =
  | { t: number; kind: 'flow'; from: string; to: string }
  | { t: number; kind: 'state'; agent: string; state: LiveState; tool: string | null }
  | { t: number; kind: 'snap'; states: Record<string, { state: LiveState; tool: string | null }> };

export interface LiveEvent {
  id: string;
  t: number;
  from: string;
  to: string;
}

export const OWNER_NODE = 'owner';
const TICK_MS = 1000;
const TOPOLOGY_TTL_MS = 30_000;
const EVENTS_KEPT = 50;
/** A heartbeat this recent means the model is producing output. */
const THINK_FRESH_MS = 6000;
/** A container this young with no heartbeat yet is still starting. */
const START_WINDOW_MS = 90_000;
/** How long a delivered reply keeps the agent green. */
const REPLY_SHOW_MS = 3000;
const PLAN_TOOLS = new Set(['TodoWrite', 'EnterPlanMode', 'ExitPlanMode', 'TaskCreate', 'TaskUpdate']);
const ORDER: LiveState[] = ['error', 'paused', 'reply', 'tool', 'plan', 'think', 'start', 'idle', 'sleep'];
const TAIL_EVERY_MS = 5000;
const SNAP_EVERY_MS = 5 * 60 * 1000;
const HISTORY_DAYS_KEPT = 3;

const events: LiveEvent[] = [];
const replyUntil = new Map<string, number>();
const sessionAgent = new Map<string, string>();
let ownerPlatformId: string | null = null;
let seq = 0;
let historyDir: string | null = null;

export function historyFile(dir: string, t: number): string {
  return path.join(dir, `history-${new Date(t).toISOString().slice(0, 10)}.jsonl`);
}

/** Append one event to the day's history file (only once the writer runs). */
export function appendHistory(event: HistoryEvent, dir: string | null = historyDir): void {
  if (!dir) return;
  try {
    fs.appendFileSync(historyFile(dir, event.t), `${JSON.stringify(event)}\n`);
  } catch (err) {
    log.warn('Atlas live state: history write failed', { err });
  }
}

/** Delete history files older than the days kept. */
export function pruneHistory(dir: string, now: number, days: number = HISTORY_DAYS_KEPT): void {
  const oldest = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  for (const name of fs.readdirSync(dir)) {
    const m = /^history-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (m && m[1] < oldest) fs.rmSync(path.join(dir, name), { force: true });
  }
}

/** State changes between two snapshots, as history events. */
export function stateChanges(
  prev: Map<string, { state: LiveState; tool: string | null }>,
  agents: { id: string; state: LiveState; tool: string | null }[],
  t: number,
): HistoryEvent[] {
  const out: HistoryEvent[] = [];
  for (const a of agents) {
    const before = prev.get(a.id);
    if (before && before.state === a.state && before.tool === a.tool) continue;
    out.push({ t, kind: 'state', agent: a.id, state: a.state, tool: a.tool });
  }
  return out;
}

/** Note that a message went from one node to another (agent ids, or OWNER_NODE). */
export function recordFlow(from: string, to: string, id?: string, at: number = Date.now()): void {
  if (!from || !to || from === to) return;
  events.push({ id: id ?? `f-${at}-${(seq += 1)}`, t: at, from, to });
  if (events.length > EVENTS_KEPT) events.splice(0, events.length - EVENTS_KEPT);
  appendHistory({ t: at, kind: 'flow', from, to });
}

export function _resetAtlasLiveForTesting(): void {
  events.length = 0;
  replyUntil.clear();
  sessionAgent.clear();
  ownerPlatformId = null;
  seq = 0;
  historyDir = null;
}

export function recentFlows(): LiveEvent[] {
  return [...events];
}

/** Which folders have a fixed role (atlas.config.json `agents`). */
export type AgentFolders = Pick<AtlasConfig['agents'], 'orchestrator' | 'personal' | 'people'>;

/** The suffix of a project lead's folder: `<project code>-archon`. */
export const PROJECT_LEAD_SUFFIX = '-archon';

/** The role of an agent by its folder; team folders come from the team templates. */
export function roleOf(
  folder: string,
  poleis: Map<string, string>,
  leads: Set<string>,
  members: Set<string>,
  fixed: AgentFolders = atlasConfig().agents,
): LiveRole {
  if (fixed.personal.includes(folder)) return 'personal';
  if (folder === fixed.orchestrator) return 'manager';
  if (fixed.people.includes(folder)) return 'people';
  if (leads.has(folder)) return 'lead';
  if (members.has(folder)) return 'member';
  const code = polisOf(folder, [...poleis.keys()]);
  if (code) return folder === `${code}${PROJECT_LEAD_SUFFIX}` ? 'archon' : 'helper';
  return 'member';
}

/** What one running session is doing, from its container start, heartbeat and tool in flight. */
export function sessionState(
  now: number,
  startedMs: number | undefined,
  heartbeatMs: number,
  tool: string | null,
  rateLimited: boolean,
): LiveState {
  if (rateLimited) return 'error';
  if (tool) return PLAN_TOOLS.has(tool) ? 'plan' : 'tool';
  if (heartbeatMs > 0 && now - heartbeatMs < THINK_FRESH_MS) return 'think';
  if (startedMs !== undefined && heartbeatMs < startedMs && now - startedMs < START_WINDOW_MS) return 'start';
  return 'idle';
}

/** The most telling of several states (an agent can have several sessions). */
export function strongest(states: LiveState[]): LiveState {
  return states.reduce<LiveState>((best, s) => (ORDER.indexOf(s) < ORDER.indexOf(best) ? s : best), 'sleep');
}

export const TEAM_TEMPLATES_DIR = path.join(process.cwd(), 'deploy', 'team-templates');

/**
 * The teams from deploy/team-templates/*.json: name, lead folder, member folders. A template looks like
 * `{ "team": "research", "lead": { "folder": "research-lead" }, "members": [{ "folder": "researcher" }] }`.
 */
export function teamSpecs(dir: string = TEAM_TEMPLATES_DIR): TeamSpec[] {
  const out: TeamSpec[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return out; // No team templates: everyone unknown is drawn as a member.
  }
  for (const name of names.sort()) {
    try {
      const spec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as {
        team?: string;
        lead?: { folder?: string };
        members?: { folder?: string }[];
      };
      if (!spec.lead?.folder) continue;
      out.push({
        team: spec.team || name.slice(0, -5),
        lead: spec.lead.folder,
        members: (spec.members ?? []).map((m) => m.folder).filter((f): f is string => Boolean(f)),
      });
    } catch {
      // A broken template is skipped.
    }
  }
  return out;
}

function teamFolders(dir: string): { leads: Set<string>; members: Set<string> } {
  const specs = teamSpecs(dir);
  return {
    leads: new Set(specs.map((t) => t.lead)),
    members: new Set(specs.flatMap((t) => t.members)),
  };
}

/**
 * Folders the owner may chat with (when the agent runs on the subscription): personal agents, the orchestrator,
 * team leads and project leads.
 */
export function isLeadFolder(
  folder: string,
  teamLeads: Set<string>,
  fixed: Pick<AgentFolders, 'orchestrator' | 'personal'> = atlasConfig().agents,
): boolean {
  return (
    fixed.personal.includes(folder) ||
    folder === fixed.orchestrator ||
    teamLeads.has(folder) ||
    (folder.endsWith(PROJECT_LEAD_SUFFIX) && folder.length > PROJECT_LEAD_SUFFIX.length)
  );
}

/** The polis code a folder belongs to (`<code>-<role>`), longest code first. */
function polisOf(folder: string, codes: string[]): string | undefined {
  return [...codes].sort((a, b) => b.length - a.length).find((c) => folder.startsWith(`${c}-`));
}

/**
 * One cluster per project (polis) that has a lead and per team whose lead exists. The entry thread of every
 * cluster comes from the orchestrator.
 */
export function buildClusters(
  groups: { id: string; folder: string }[],
  poleis: Map<string, string>,
  teams: TeamSpec[],
  paused: (code: string) => boolean,
  orchestrator: string = atlasConfig().agents.orchestrator,
): LiveCluster[] {
  const byFolder = new Map(groups.map((g) => [g.folder, g.id]));
  const entry = byFolder.get(orchestrator) ?? null;
  const codes = [...poleis.keys()];
  const out: LiveCluster[] = [];
  for (const code of [...codes].sort()) {
    const lead = byFolder.get(`${code}${PROJECT_LEAD_SUFFIX}`);
    if (!lead) continue;
    const helpers = groups.filter((g) => g.id !== lead && polisOf(g.folder, codes) === code).map((g) => g.id);
    out.push({
      id: `polis:${code}`,
      kind: 'polis',
      title: poleis.get(code) ?? code,
      lead,
      members: [lead, ...helpers],
      entry,
      paused: paused(code),
    });
  }
  for (const team of teams) {
    const lead = byFolder.get(team.lead);
    if (!lead) continue;
    const members = team.members.map((f) => byFolder.get(f)).filter((id): id is string => Boolean(id));
    out.push({
      id: `team:${team.team}`,
      kind: 'team',
      title: team.team.charAt(0).toUpperCase() + team.team.slice(1),
      lead,
      members: [lead, ...members],
      entry,
      paused: false,
    });
  }
  return out;
}

/** A project is paused while `<poleisRoot>/<code>/paused.json` exists. */
function polisPaused(code: string, root: string = atlasConfig().poleisRoot): boolean {
  return fs.existsSync(path.join(root, code, 'paused.json'));
}

function rateLimited(agentGroupId: string, sessionId: string, now: number): boolean {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(sessionDir(agentGroupId, sessionId), '.rate-limit.json'), 'utf8'),
    ) as {
      windows?: Record<string, { status?: string; resetsAt?: number }>;
    };
    return Object.values(raw.windows ?? {}).some((w) => w?.status === 'rejected' && (w.resetsAt ?? 0) > now);
  } catch {
    return false;
  }
}

/** The file the agent runner writes when the subscription limit stops a turn. */
export const LIMIT_HOLD_FILE = '.limit-hold.json';

/** When the limit hold of a session dir resets (epoch ms), or null when there is no hold. */
export function limitHoldUntil(dir: string): number | null {
  try {
    const hold = JSON.parse(fs.readFileSync(path.join(dir, LIMIT_HOLD_FILE), 'utf8')) as { resetsAt?: unknown };
    return typeof hold.resetsAt === 'number' && Number.isFinite(hold.resetsAt) ? hold.resetsAt : 0;
  } catch {
    return null;
  }
}

function mtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

interface Topology {
  at: number;
  agents: Omit<LiveAgent, 'state' | 'tool'>[];
  links: { from: string; to: string }[];
  clusters: LiveCluster[];
  /** Per agent: destination name → agent id or 'owner' (to name the receiver in the feed). */
  names: Map<string, Map<string, string>>;
}
let topology: Topology | null = null;

async function loadTopology(now: number): Promise<Topology> {
  if (topology && now - topology.at < TOPOLOGY_TTL_MS) return topology;
  const config = atlasConfig();
  const groups = await getAllAgentGroups();
  const configs = new Map((await getAllContainerConfigs()).map((c) => [c.agent_group_id, c]));
  const poleis = polisTitles();
  const teams = teamSpecs();
  const { leads, members } = teamFolders(TEAM_TEMPLATES_DIR);
  const clusters = buildClusters(
    groups,
    poleis,
    teams,
    (code) => polisPaused(code, config.poleisRoot),
    config.agents.orchestrator,
  );
  const clusterOf = new Map<string, string>();
  for (const c of clusters) for (const m of c.members) if (!clusterOf.has(m)) clusterOf.set(m, c.id);
  const keyed = keyedAgents(DATA_DIR, config.agents.apiKey, new Map(groups.map((g) => [g.id, g.folder])));
  // The owner's own chat: from the config, else the chat behind any agent's `owner` destination.
  const ownerMg = config.owner
    ? await getMessagingGroupByPlatform(config.owner.channel, config.owner.platformId)
    : undefined;
  if (config.owner) ownerPlatformId = config.owner.platformId;
  const chatOn = config.owner !== null;
  const ids = new Set(groups.map((g) => g.id));
  const agents: Topology['agents'] = [];
  const links: Topology['links'] = [];
  const seen = new Set<string>();
  const names = new Map<string, Map<string, string>>();
  const link = (a: string, b: string) => {
    const key = [a, b].sort().join('|');
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ from: a, to: b });
  };
  for (const g of groups) {
    const container = configs.get(g.id);
    const code = polisOf(g.folder, [...poleis.keys()]);
    agents.push({
      id: g.id,
      name: g.name.replace(/\s*·.*$/, ''),
      project: code ? (poleis.get(code) ?? code) : null,
      model: container?.model ? modelLabel(container.model) : null,
      role: roleOf(g.folder, poleis, leads, members, config.agents),
      effort: container?.effort ?? null,
      billing: keyed.has(g.id) ? 'api' : 'subscription',
      folder: g.folder,
      lead: chatOn && !keyed.has(g.id) && isLeadFolder(g.folder, leads, config.agents),
      cluster: clusterOf.get(g.id) ?? null,
    });
    const own = new Map<string, string>();
    names.set(g.id, own);
    for (const d of await getDestinations(g.id)) {
      if (d.target_type === 'agent') own.set(d.local_name, d.target_id);
      if (d.target_type === 'agent' && ids.has(d.target_id)) link(g.id, d.target_id);
      const toOwner = ownerMg ? d.target_id === ownerMg.id : d.local_name === 'owner';
      if (d.target_type === 'channel' && toOwner) {
        own.set(d.local_name, OWNER_NODE);
        link(OWNER_NODE, g.id);
        if (!ownerPlatformId) ownerPlatformId = (await getMessagingGroup(d.target_id))?.platform_id ?? null;
      }
    }
  }
  topology = { at: now, agents, links, clusters, names };
  return topology;
}

async function snapshot(
  now: number,
): Promise<{ agents: LiveAgent[]; links: Topology['links']; clusters: LiveCluster[] }> {
  const topo = await loadTopology(now);
  const states = new Map<string, LiveState[]>();
  const tools = new Map<string, string>();
  const toolSince = new Map<string, number>();
  const pausedUntil = new Map<string, number>();
  for (const session of await getActiveSessions()) {
    const gid = session.agent_group_id;
    // A hold outlives the container: the agent stays paused until the host resumes it.
    const held = limitHoldUntil(sessionDir(gid, session.id));
    if (held !== null) pausedUntil.set(gid, Math.max(pausedUntil.get(gid) ?? 0, held));
    if (!isContainerRunning(session.id)) continue;
    sessionAgent.set(session.id, gid);
    const state = await withExistingMailboxSession(gid, session.id, (mailbox) => mailbox.getContainerState());
    const tool = state?.currentTool ?? null;
    const s = sessionState(
      now,
      getContainerStartedAtMs(session.id),
      mtime(heartbeatPath(gid, session.id)),
      tool,
      rateLimited(gid, session.id, now),
    );
    states.set(gid, [...(states.get(gid) ?? []), s]);
    if (tool) {
      tools.set(gid, tool);
      const since = Date.parse(state?.toolStartedAt ?? '');
      if (!Number.isNaN(since)) toolSince.set(gid, since);
    }
  }
  const agents: LiveAgent[] = [
    {
      id: OWNER_NODE,
      name: 'You',
      project: null,
      model: null,
      role: 'owner',
      state: 'idle',
      tool: null,
      folder: null,
      lead: false,
      cluster: null,
    },
  ];
  for (const a of topo.agents) {
    const held = pausedUntil.get(a.id);
    // Work held by the subscription limit shows as `paused` instead of the limit error.
    let state: LiveState = held !== undefined ? 'paused' : strongest(states.get(a.id) ?? []);
    if ((replyUntil.get(a.id) ?? 0) > now && state !== 'error' && state !== 'paused') state = 'reply';
    agents.push({
      ...a,
      state,
      ...(held !== undefined ? { pausedUntil: held || null } : {}),
      tool: tools.get(a.id) ?? null,
      toolStartedAt: toolSince.get(a.id) ?? null,
      ...contextFields(a.id, a.billing, now),
    });
  }
  return { agents, links: topo.links, clusters: topo.clusters };
}

const CACHE_TTL_SUBSCRIPTION_MS = 3_600_000;
const CACHE_TTL_API_MS = 300_000;

/** Context fill against the agent's compact limit, and how long its prompt cache stays warm. */
export function contextFields(
  agentGroupId: string,
  billing: LiveAgent['billing'],
  now: number,
  reading: ContextReading | null = tail?.context.get(agentGroupId) ?? null,
  limit: number = contextLimitFor(agentGroupId),
): Pick<LiveAgent, 'context' | 'contextUsed' | 'contextLimit' | 'cacheUntil'> {
  if (!reading) return { context: null, contextUsed: null, contextLimit: limit, cacheUntil: null };
  // Just compacted: the summary is not cached yet; the next answer writes a small cache.
  if (reading.compacted) {
    return {
      context: Math.min(1, reading.used / limit),
      contextUsed: reading.used,
      contextLimit: limit,
      cacheUntil: null,
    };
  }
  const ttl = reading.cacheTtlMs ?? (billing === 'api' ? CACHE_TTL_API_MS : CACHE_TTL_SUBSCRIPTION_MS);
  const until = reading.t + ttl;
  return {
    context: Math.min(1, reading.used / limit),
    contextUsed: reading.used,
    contextLimit: limit,
    cacheUntil: until > now ? until : null,
  };
}

/** Whole-system pause (atlas-pause): since when and why, or null while running. */
function pauseState(): { since: string | null; reason: string | null } | null {
  if (!isAtlasPaused()) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(PAUSE_FILE, 'utf8')) as { since?: unknown; reason?: unknown };
    return {
      since: typeof raw.since === 'string' ? raw.since : null,
      reason: typeof raw.reason === 'string' ? raw.reason : null,
    };
  } catch {
    return { since: null, reason: null };
  }
}

async function agentOfSession(sessionId: string): Promise<string | null> {
  const known = sessionAgent.get(sessionId);
  if (known) return known;
  const session = await getSession(sessionId);
  if (!session) return null;
  sessionAgent.set(sessionId, session.agent_group_id);
  return session.agent_group_id;
}

let started = false;
let tail: TranscriptTail | null = null;
/** The agents of the latest snapshot, for the compact check (atlas-compact.ts). */
let lastAgents: LiveAgent[] = [];

/** The agents as on the dashboard right now (empty until the first snapshot). */
export function liveAgents(): LiveAgent[] {
  return lastAgents;
}

/** The latest context reading of an agent from its transcripts (null until the live writer has read them). */
export function agentContext(agentGroupId: string): ContextReading | null {
  return tail?.context.get(agentGroupId) ?? null;
}

function writeJson(file: string, body: unknown): void {
  fs.writeFileSync(`${file}.new`, JSON.stringify(body));
  fs.renameSync(`${file}.new`, file);
}

/** Read the new transcript lines and write feed.json and files.json. */
async function pollTranscripts(dir: string, now: number): Promise<void> {
  if (!tail) return;
  const topo = await loadTopology(now);
  const people = atlasConfig().dashboard.includePeopleInFeed;
  const shown = topo.agents.filter((a) => people || a.role !== 'people').map((a) => a.id);
  tail.poll(shown, now, (agent, name) => topo.names.get(agent)?.get(name) ?? null);
  const allowed = new Set(shown);
  writeJson(path.join(dir, 'feed.json'), { generatedAt: now, items: tail.feed.filter((f) => allowed.has(f.agent)) });
  writeJson(path.join(dir, 'files.json'), { generatedAt: now, items: tail.files.filter((f) => allowed.has(f.agent)) });
}

/** Start writing live.json once a second. Does nothing under tests. */
export function startAtlasLive(dataDir: string = DATA_DIR): void {
  if (started || process.env.VITEST) return;
  started = true;
  const dir = path.join(dataDir, 'dashboard');
  const file = path.join(dir, 'live.json');
  fs.mkdirSync(dir, { recursive: true });
  historyDir = dir;
  tail = new TranscriptTail(path.join(dataDir, 'v2-sessions'));
  const previous = new Map<string, { state: LiveState; tool: string | null }>();
  let lastSnap = 0;
  let lastTail = 0;
  let lastPrune = 0;
  addWorkStatusObserver({
    started({ sessionId, agentGroupId, platformId }) {
      sessionAgent.set(sessionId, agentGroupId);
      if (ownerPlatformId && platformId === ownerPlatformId) recordFlow(OWNER_NODE, agentGroupId);
    },
    delivered(sessionId, platformId) {
      void agentOfSession(sessionId).then((gid) => {
        if (!gid) return;
        replyUntil.set(gid, Date.now() + REPLY_SHOW_MS);
        if (ownerPlatformId && platformId === ownerPlatformId) recordFlow(gid, OWNER_NODE);
      });
    },
    stopped() {
      // The next snapshot sees the container gone.
    },
  });
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const now = Date.now();
      const { agents, links, clusters } = await snapshot(now);
      lastAgents = agents;
      writeJson(file, {
        t: now,
        agents,
        links,
        clusters,
        events: recentFlows(),
        paused: pauseState(),
        roles: atlasConfig().roles,
      });
      const changes = stateChanges(previous, agents, now);
      for (const a of agents) previous.set(a.id, { state: a.state, tool: a.tool });
      if (now - lastSnap >= SNAP_EVERY_MS) {
        lastSnap = now;
        appendHistory({ t: now, kind: 'snap', states: Object.fromEntries(previous) });
      } else {
        for (const change of changes) appendHistory(change);
      }
      if (now - lastTail >= TAIL_EVERY_MS) {
        lastTail = now;
        await pollTranscripts(dir, now);
      }
      if (now - lastPrune >= 3_600_000) {
        lastPrune = now;
        pruneHistory(dir, now);
      }
    } catch (err) {
      log.warn('Atlas live state: write failed', { err });
    } finally {
      busy = false;
    }
  };
  setInterval(() => void tick(), TICK_MS).unref();
}
