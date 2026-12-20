/**
 * Atlas layer: one JSON config for the dashboard, its chat, the auto-compact and the role names.
 *
 * File: `atlas.config.json` at the repo root (or the path in ATLAS_CONFIG). Every key is optional; a missing or
 * broken file means the defaults below. The keys are documented in `atlas.config.example.json` and
 * `atlas.config.md`. The Python scripts in deploy/dashboard read the same file.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isValidTimezone } from './timezone.js';

export type RoleKey =
  'orchestrator' | 'lead' | 'builder' | 'integrator' | 'designer' | 'writer' | 'security' | 'tester' | 'researcher';

/** Display names of the roles: the Greek theme. */
export const DEFAULT_ROLES: Record<RoleKey, string> = {
  orchestrator: 'Nous',
  lead: 'Archon',
  builder: 'Tekton',
  integrator: 'Porthmeus',
  designer: 'Zographos',
  writer: 'Rhetor',
  security: 'Phylax',
  tester: 'Elenchos',
  researcher: 'Skopos',
};

export interface OwnerConfig {
  /** Channel type of the owner's own chat with the bot, e.g. `telegram`. */
  channel: string;
  /** Platform id of that chat as stored in messaging_groups.platform_id, e.g. `telegram:123456789`. */
  platformId: string;
  /** Namespaced user id of the owner (`telegram:123456789`); default: the DB owner on that channel. */
  userId: string | null;
}

export interface AtlasConfig {
  /** IANA time zone for "today", "this week" and "this month" in the cost cards. */
  timezone: string;
  dashboard: {
    /** Address the dashboard web server binds to. */
    bind: string;
    port: number;
    /** Tailscale logins allowed to chat, pause and compact when bound to a tailnet address. */
    allowedLogins: string[];
    /** Show the feed of the agents that answer other people (role `people`). */
    includePeopleInFeed: boolean;
  };
  /** The owner's own chat; null hides the dashboard chat with the leads. */
  owner: OwnerConfig | null;
  roles: Record<RoleKey, string>;
  agents: {
    /** Folder of the orchestrator agent. */
    orchestrator: string;
    /** Folders of the owner's personal agents. */
    personal: string[];
    /** Folders of agents that answer other people (never offered in the dashboard chat). */
    people: string[];
    /** Agent group ids or folders billed with an API key instead of the subscription. */
    apiKey: string[];
  };
  autoCompact: {
    enabled: boolean;
    /** Compact when the prompt cache has at most this many minutes left. */
    leadMinutes: number;
    /** Below this context size a compact is not worth its cost. */
    minTokens: number;
  };
  /** Folder that holds one directory per project (its `paused.json` marks a paused project). */
  poleisRoot: string;
}

export function defaultConfig(): AtlasConfig {
  return {
    timezone: 'UTC',
    dashboard: { bind: '127.0.0.1', port: 10260, allowedLogins: [], includePeopleInFeed: false },
    owner: null,
    roles: { ...DEFAULT_ROLES },
    agents: { orchestrator: 'orchestrator', personal: [], people: [], apiKey: [] },
    autoCompact: { enabled: true, leadMinutes: 5, minTokens: 60_000 },
    poleisRoot: path.join(path.dirname(process.cwd()), 'poleis'), // next to the checkout, as deploy/atlas-polis
  };
}

export function configPath(): string {
  return process.env.ATLAS_CONFIG || path.join(process.cwd(), 'atlas.config.json');
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [];
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

/** Merge a parsed config over the defaults; anything of the wrong type keeps its default. */
export function parseConfig(raw: unknown): AtlasConfig {
  const def = defaultConfig();
  const r = obj(raw);
  const dash = obj(r.dashboard);
  const owner = obj(r.owner);
  const agents = obj(r.agents);
  const auto = obj(r.autoCompact);
  const roles = obj(r.roles);
  const tz = text(r.timezone, def.timezone);
  const channel = text(owner.channel, '');
  const platformId = text(owner.platformId, '');
  const home = text(r.poleisRoot, def.poleisRoot);
  return {
    timezone: isValidTimezone(tz) ? tz : def.timezone,
    dashboard: {
      bind: text(dash.bind, def.dashboard.bind),
      port: int(dash.port, def.dashboard.port, 1, 65535),
      allowedLogins: texts(dash.allowedLogins),
      includePeopleInFeed: dash.includePeopleInFeed === true,
    },
    owner: channel && platformId ? { channel, platformId, userId: text(owner.userId, '') || null } : null,
    roles: Object.fromEntries(
      (Object.keys(DEFAULT_ROLES) as RoleKey[]).map((k) => [k, text(roles[k], DEFAULT_ROLES[k])]),
    ) as Record<RoleKey, string>,
    agents: {
      orchestrator: text(agents.orchestrator, def.agents.orchestrator),
      personal: texts(agents.personal),
      people: texts(agents.people),
      apiKey: texts(agents.apiKey),
    },
    autoCompact: {
      enabled: auto.enabled !== false,
      leadMinutes: int(auto.leadMinutes, def.autoCompact.leadMinutes, 1, 55),
      minTokens: int(auto.minTokens, def.autoCompact.minTokens, 0, 10_000_000),
    },
    poleisRoot: home.startsWith('~/') ? path.join(os.homedir(), home.slice(2)) : home,
  };
}

let cache: { at: number; file: string; config: AtlasConfig } | null = null;
const CACHE_MS = 5000;

/** The Atlas config, re-read at most every 5 seconds so edits apply without a restart. */
export function atlasConfig(file: string = configPath(), now: number = Date.now()): AtlasConfig {
  if (cache && cache.file === file && now - cache.at < CACHE_MS) return cache.config;
  let raw: unknown = {};
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // Missing or broken: the defaults.
  }
  const config = parseConfig(raw);
  cache = { at: now, file, config };
  return config;
}

export function _resetAtlasConfigForTesting(): void {
  cache = null;
}
