/**
 * Atlas layer: small lookups the live dashboard needs about agents and projects.
 *
 * - keyedAgents: which agent groups are billed with an API key rather than the subscription. From the config
 *   (`agents.apiKey`, agent group ids or folders) plus, when present, the agent ids of a per-agent credential file
 *   (`data/onecli/agent-credentials.json`, `{ "agents": { "<agent group id>": … } }`; only its keys are read).
 * - modelLabel: `claude-opus-5-5` → `Opus 5.5`.
 * - polisTitles: project code → title, from deploy/polis-templates/<code>.json (`title`).
 */
import fs from 'node:fs';
import path from 'node:path';

import { atlasConfig } from './atlas-config.js';
import { DATA_DIR } from './config.js';

export const POLIS_TEMPLATES_DIR = path.join(process.cwd(), 'deploy', 'polis-templates');

/** Agent group ids billed with an API key. `folderOf` maps ids to folders so config entries may name folders. */
export function keyedAgents(
  dataDir: string = DATA_DIR,
  configured: string[] = atlasConfig().agents.apiKey,
  folderOf: Map<string, string> = new Map(),
): Set<string> {
  const out = new Set<string>();
  const wanted = new Set(configured);
  for (const id of configured) out.add(id);
  for (const [id, folder] of folderOf) if (wanted.has(folder)) out.add(id);
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'onecli', 'agent-credentials.json'), 'utf8')) as {
      agents?: unknown;
    };
    if (parsed.agents && typeof parsed.agents === 'object' && !Array.isArray(parsed.agents)) {
      for (const id of Object.keys(parsed.agents)) out.add(id);
    }
  } catch {
    // No per-agent credentials.
  }
  return out;
}

/** `claude-opus-5-5` → `Opus 5.5`; anything else stays as it is. */
export function modelLabel(model: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(model);
  if (!m) return model;
  return `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}

/** Project code → title, from the project templates; empty when there are none. */
export function polisTitles(dir: string = POLIS_TEMPLATES_DIR): Map<string, string> {
  const titles = new Map<string, string>();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return titles;
  }
  for (const name of names.sort()) {
    const code = name.slice(0, -5);
    try {
      const spec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as { title?: unknown };
      titles.set(code, typeof spec.title === 'string' && spec.title ? spec.title : code);
    } catch {
      titles.set(code, code);
    }
  }
  return titles;
}
