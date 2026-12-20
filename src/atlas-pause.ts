/**
 * Atlas layer: pause all of Atlas.
 *
 * While `data/atlas-paused.json` exists no agent container starts: the wake path refuses and the
 * sweep does not try. Messages and due tasks stay pending in each session and are handled when the
 * file is removed (the sweep wakes those sessions on its next pass), as after a limit stop.
 * Set and cleared by `atlas-pause on|off` (deploy/atlas-pause), which also stops running containers.
 * `atlas-pause allow <session-id>…` lists sessions that may still wake (`allow` in the file),
 * e.g. to compact a few agents while the rest stays paused.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';

export const PAUSE_FILE = path.join(DATA_DIR, 'atlas-paused.json');

let cache: { at: number; paused: boolean; allow: Set<string> } | null = null;

function readPause(file: string): { paused: boolean; allow: Set<string> } {
  if (!fs.existsSync(file)) return { paused: false, allow: new Set() };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { allow?: unknown };
    const allow = Array.isArray(parsed.allow) ? parsed.allow.filter((x): x is string => typeof x === 'string') : [];
    return { paused: true, allow: new Set(allow) };
  } catch {
    return { paused: true, allow: new Set() };
  }
}

/**
 * True while Atlas is paused for this session (or for everything when no session is given).
 * A session listed in the file's `allow` may still wake. Re-checked at most once a second.
 */
export function isAtlasPaused(sessionId?: string, file: string = PAUSE_FILE, now: number = Date.now()): boolean {
  let state: { paused: boolean; allow: Set<string> };
  if (file === PAUSE_FILE && cache && now - cache.at < 1000) state = cache;
  else {
    state = readPause(file);
    if (file === PAUSE_FILE) cache = { at: now, ...state };
  }
  return state.paused && !(sessionId !== undefined && state.allow.has(sessionId));
}
