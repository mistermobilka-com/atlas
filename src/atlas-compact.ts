/**
 * Atlas layer: compact an agent's context on demand and before its prompt cache expires.
 *
 * Compacting means writing `/compact` into the agent's session (the runner hands it to Claude Code as a
 * native command) and waking it. Manual: the dashboard's Compact button (atlas-dashboard-chat.ts, op
 * `compact`). Automatic: once a minute, a subscription agent that is idle, holds a big context and whose
 * prompt cache expires within 5 minutes is compacted while the cache is still warm, so its next answer
 * writes a small cache instead of the whole context again. Never while Atlas is paused or the agent works.
 * Tuned or turned off with `autoCompact` in atlas.config.json (`enabled`, `leadMinutes`, `minTokens`).
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

import { atlasConfig } from './atlas-config.js';
import { isAtlasPaused } from './atlas-pause.js';
import { liveAgents, type LiveAgent, agentContext } from './atlas-live.js';
import { getActiveSessions } from './db/sessions.js';
import { log } from './log.js';
import { requestWake } from './request-wake.js';
import { sessionDir, writeSessionMessage } from './session-manager.js';
import type { Session } from './types.js';

/** Auto-compact fires when the cache has at most this long left (default; config `autoCompact.leadMinutes`). */
export const AUTO_LEAD_MS = 5 * 60_000;
/** Below this context size a compact is not worth its cost (default; config `autoCompact.minTokens`). */
export const AUTO_MIN_TOKENS = 60_000;
/** A second compact of the same agent is refused for this long. */
const REPEAT_MS = 3 * 60_000;
const BUSY = new Set(['start', 'think', 'plan', 'tool', 'reply']);

export type CompactResult = { ok: true; sessionId: string } | { ok: false; error: string };

/** Last compact per agent, and the context reading it was made for (auto runs once per reading). */
const lastCompact = new Map<string, { at: number; readingT: number }>();

export function _resetCompactForTesting(): void {
  lastCompact.clear();
}

/** Why this agent may not be compacted now, or null. */
export function compactRefusal(
  agent: LiveAgent | undefined,
  paused: boolean,
  now: number,
  last: { at: number } | undefined,
): string | null {
  if (!agent || agent.role === 'owner') return 'unknown agent';
  if (paused) return 'Atlas is paused';
  if (BUSY.has(agent.state)) return 'the agent is working; compact it when it is idle';
  if (agent.state === 'error' || agent.state === 'paused') return 'the agent is stopped by the limit';
  if (last && now - last.at < REPEAT_MS) return 'a compact was just started';
  return null;
}

/** Whether the automatic check should compact this agent now. */
export function autoCompactDue(
  agent: LiveAgent,
  readingT: number | null,
  now: number,
  last: { readingT: number } | undefined,
  tuning: { leadMs: number; minTokens: number } = { leadMs: AUTO_LEAD_MS, minTokens: AUTO_MIN_TOKENS },
): boolean {
  if (agent.billing !== 'subscription' || agent.role === 'owner') return false;
  if (agent.state !== 'idle' && agent.state !== 'sleep') return false;
  if (!agent.cacheUntil || readingT === null) return false;
  if ((agent.contextUsed ?? 0) < tuning.minTokens) return false;
  const left = agent.cacheUntil - now;
  if (left <= 30_000 || left > tuning.leadMs) return false;
  // Once per piece of work: after a compact, wait for a newer answer before compacting again.
  return !last || readingT > last.readingT;
}

function continuationOf(session: Session): string | null {
  const file = path.join(sessionDir(session.agent_group_id, session.id), 'outbound.db');
  if (!fs.existsSync(file)) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true, fileMustExist: true });
    const row = db.prepare("SELECT value FROM session_state WHERE key = 'continuation:claude'").get() as
      { value?: string } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** The session to compact: the one running the conversation of the latest reading, else the latest active one. */
export function pickSession(
  sessions: Session[],
  transcript: string | undefined,
  continuation = continuationOf,
): Session | null {
  if (!sessions.length) return null;
  if (transcript) {
    const match = sessions.find((s) => continuation(s) === transcript);
    if (match) return match;
  }
  return [...sessions].sort((a, b) => (b.last_active ?? b.created_at).localeCompare(a.last_active ?? a.created_at))[0];
}

/** Queue `/compact` for the agent and wake it. */
export async function compactAgent(
  agentGroupId: string,
  why: 'manual' | 'auto',
  now: number = Date.now(),
): Promise<CompactResult> {
  const agent = liveAgents().find((a) => a.id === agentGroupId);
  const refusal = compactRefusal(agent, isAtlasPaused(), now, lastCompact.get(agentGroupId));
  if (refusal) return { ok: false, error: refusal };
  const reading = agentContext(agentGroupId);
  const sessions = (await getActiveSessions()).filter((s) => s.agent_group_id === agentGroupId);
  const session = pickSession(sessions, reading?.transcript);
  if (!session) return { ok: false, error: 'the agent has no active session' };
  const id = `compact-${now}-${Math.random().toString(36).slice(2, 8)}`;
  await writeSessionMessage(agentGroupId, session.id, {
    id,
    kind: 'chat',
    timestamp: new Date(now).toISOString(),
    content: JSON.stringify({ text: '/compact' }),
    trigger: true,
  });
  lastCompact.set(agentGroupId, { at: now, readingT: reading?.t ?? now });
  await requestWake(session, 'cli').catch(() => false);
  log.info('Atlas compact queued', { agentGroupId, sessionId: session.id, why, used: reading?.used ?? null });
  return { ok: true, sessionId: session.id };
}

/** One pass of the automatic check. */
export async function autoCompactOnce(now: number = Date.now()): Promise<string[]> {
  const auto = atlasConfig().autoCompact;
  if (!auto.enabled || isAtlasPaused()) return [];
  const tuning = { leadMs: auto.leadMinutes * 60_000, minTokens: auto.minTokens };
  const done: string[] = [];
  for (const agent of liveAgents()) {
    const reading = agentContext(agent.id);
    if (!autoCompactDue(agent, reading?.t ?? null, now, lastCompact.get(agent.id), tuning)) continue;
    const r = await compactAgent(agent.id, 'auto', now);
    if (r.ok) done.push(agent.id);
  }
  return done;
}

let timer: NodeJS.Timeout | null = null;

/** Run the automatic check every minute. Does nothing under tests. */
export function startAutoCompact(): void {
  if (timer || process.env.VITEST) return;
  timer = setInterval(() => {
    autoCompactOnce().catch((err) => log.warn('Atlas auto-compact failed', { err }));
  }, 60_000);
  timer.unref();
}
