/**
 * Atlas layer: per-agent auto-compact window.
 *
 * `data/compact-windows.json` maps an agent group id to the token count at which Claude Code
 * compacts that agent's context, e.g. `{ "ag-…": 400000 }`. It wins over the install-wide
 * CLAUDE_CODE_AUTO_COMPACT_WINDOW for that agent. The file lives in `data/`, which no agent
 * can write. A missing or broken file means no overrides.
 */
import fs from 'fs';
import path from 'path';

import { DATA_DIR } from './config.js';
import { readEnvFile } from './env.js';

export const COMPACT_WINDOWS_FILE = path.join(DATA_DIR, 'compact-windows.json');

const MIN = 20_000;
const MAX = 1_000_000;

export function compactWindowFor(agentGroupId: string, file: string = COMPACT_WINDOWS_FILE): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = (raw as Record<string, unknown>)[agentGroupId];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN || value > MAX) return undefined;
  return String(value);
}

/**
 * The runner starts a fresh conversation when the transcript file passes 12 MiB
 * (CLAUDE_TRANSCRIPT_ROTATE_BYTES). A 400k-token context with tool output passes that long before
 * it compacts, so agents with their own window get a larger cap: 64 MiB.
 */
export const ROTATE_BYTES_WITH_WINDOW = String(64 * 1024 * 1024);

/** The runner's own default when no window is set (container/agent-runner/src/providers/claude.ts). */
export const DEFAULT_COMPACT_WINDOW = 165_000;

/** Tokens an agent's context may hold before Claude Code compacts it: own window, else the install-wide one. */
export function contextLimitFor(agentGroupId: string, file: string = COMPACT_WINDOWS_FILE): number {
  const own = compactWindowFor(agentGroupId, file);
  if (own) return Number(own);
  const key = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
  const wide = (process.env[key] || readEnvFile([key])[key] || '').trim();
  return /^[1-9]\d*$/.test(wide) ? Number(wide) : DEFAULT_COMPACT_WINDOW;
}
