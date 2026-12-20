/**
 * Atlas layer: what the dashboard's side panel and memory rings read from the agents' own transcripts.
 *
 * Only new bytes are read each time (the offset of every transcript is kept). From each line it takes:
 * - how full the model context was on the latest answer (usage), as a share of the model's window;
 * - what the agent itself said: the text of send_message and its plain answer text, without <internal> blocks,
 *   cut to 200 characters, with anything that looks like a token or key masked;
 * - which files it read or changed (paths only).
 * Prompts (the owner's messages, incoming messages) and tool results are never taken.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface FeedItem {
  t: number;
  agent: string;
  to: string | null;
  text: string;
}

export interface FileItem {
  t: number;
  agent: string;
  path: string;
  op: 'read' | 'write';
}

export interface ContextReading {
  t: number;
  /** Share of the context window, 0..1. */
  value: number;
  /** Tokens in the context on that answer. */
  used: number;
  /** Prompt-cache lifetime seen on the agent's latest cache write (5 min or 1 h), when known. */
  cacheTtlMs?: number;
  /** Id of the conversation (transcript file name without .jsonl) the reading comes from. */
  transcript?: string;
  /** The reading is a compaction: `used` is the summary size and no cache holds it yet. */
  compacted?: boolean;
}

/** The model context window the share is taken of. */
export const CONTEXT_WINDOW = 1_000_000;
const TEXT_MAX = 200;
const FEED_KEPT = 100;
const FILES_KEPT = 3000;
const BOOTSTRAP_BYTES = 512 * 1024;
const READ_MAX_BYTES = 4 * 1024 * 1024;
const READ_TOOLS = new Set(['Read']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'MultiEdit']);
const MASK = '•••';
const MESSAGE_TAG = /<message\s+to="([^"]+)"[^>]*>([\s\S]*?)(?:<\/message>|$)/g;

/** Replace anything that looks like a secret with •••. */
export function maskSecrets(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, MASK)
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, MASK)
    .replace(/github_pat_[A-Za-z0-9_]{16,}/g, MASK)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, MASK)
    .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}/g, MASK)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi, `$1${MASK}`)
    .replace(
      /\b((?:password|passwd|pwd|secret|token|api[_-]?key|apikey)["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi,
      `$1${MASK}`,
    )
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, MASK)
    .replace(/[A-Za-z0-9+_-]{40,}={0,2}/g, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? MASK : m));
}

/** The text without <internal>…</internal> blocks, on one line, cut short. */
export function cleanText(text: string): string {
  const visible = text
    .replace(/<internal>[\s\S]*?(?:<\/internal>|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!visible) return '';
  const masked = maskSecrets(visible);
  return masked.length > TEXT_MAX ? `${masked.slice(0, TEXT_MAX - 1)}…` : masked;
}

function toolName(name: string): string {
  return name.replace(/^mcp__.+?__/, '');
}

export interface ParsedLine {
  context?: ContextReading;
  feed: FeedItem[];
  files: FileItem[];
}

/** Read one transcript line of one agent. `resolveTo` turns a destination name into an agent id or 'owner'. */
export function parseTranscriptLine(
  line: string,
  agent: string,
  resolveTo: (name: string) => string | null = () => null,
): ParsedLine {
  const out: ParsedLine = { feed: [], files: [] };
  let d: {
    type?: string;
    subtype?: string;
    compactMetadata?: { postTokens?: unknown };
    timestamp?: string;
    message?: { role?: string; content?: unknown; usage?: Record<string, unknown> };
  };
  try {
    d = JSON.parse(line);
  } catch {
    return out;
  }
  // A compaction shrinks the context before the agent's next answer shows it: read the summary size.
  if (d.type === 'system' && d.subtype === 'compact_boundary') {
    const post = d.compactMetadata?.postTokens;
    if (typeof post === 'number' && post > 0) {
      const t = Date.parse(d.timestamp ?? '') || Date.now();
      out.context = { t, value: Math.min(1, post / CONTEXT_WINDOW), used: post, compacted: true };
    }
    return out;
  }
  if (d.type !== 'assistant' || !d.message || !Array.isArray(d.message.content)) return out;
  const t = Date.parse(d.timestamp ?? '') || Date.now();
  const usage = d.message.usage;
  if (usage) {
    const n = (k: string) => (typeof usage[k] === 'number' ? (usage[k] as number) : 0);
    const used = n('input_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens');
    if (used > 0) {
      out.context = { t, value: Math.min(1, used / CONTEXT_WINDOW), used };
      const creation = usage.cache_creation as Record<string, unknown> | undefined;
      const part = (k: string) => (creation && typeof creation[k] === 'number' ? (creation[k] as number) : 0);
      if (part('ephemeral_1h_input_tokens') > 0) out.context.cacheTtlMs = 3_600_000;
      else if (part('ephemeral_5m_input_tokens') > 0) out.context.cacheTtlMs = 300_000;
    }
  }
  for (const block of d.message.content as Array<Record<string, unknown>>) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      // A final answer may address destinations with <message to="name">…</message>.
      const outside = block.text.replace(MESSAGE_TAG, (_m, dest: string, body: string) => {
        const text = cleanText(body);
        if (text) out.feed.push({ t, agent, to: resolveTo(dest) ?? dest, text });
        return ' ';
      });
      const text = cleanText(outside);
      if (text) out.feed.push({ t, agent, to: null, text });
      continue;
    }
    if (block.type !== 'tool_use' || typeof block.name !== 'string') continue;
    const input = (block.input ?? {}) as Record<string, unknown>;
    const name = toolName(block.name);
    if (name === 'send_message' && typeof input.text === 'string') {
      const text = cleanText(input.text);
      const dest = typeof input.to === 'string' ? input.to : null;
      if (text) out.feed.push({ t, agent, to: dest ? (resolveTo(dest) ?? dest) : null, text });
      continue;
    }
    const file =
      typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.notebook_path === 'string'
          ? input.notebook_path
          : null;
    if (!file) continue;
    if (READ_TOOLS.has(name)) out.files.push({ t, agent, path: maskSecrets(file), op: 'read' });
    else if (WRITE_TOOLS.has(name)) out.files.push({ t, agent, path: maskSecrets(file), op: 'write' });
  }
  return out;
}

interface FileCursor {
  offset: number;
  rest: string;
}

/** Follows the transcripts of every agent and keeps the last phrases, touched files and memory fill. */
export class TranscriptTail {
  private cursors = new Map<string, FileCursor>();
  feed: FeedItem[] = [];
  files: FileItem[] = [];
  context = new Map<string, ContextReading>();

  constructor(
    private sessionsDir: string,
    private windowMs: number = 48 * 3600 * 1000,
  ) {}

  private transcripts(agent: string): string[] {
    const root = path.join(this.sessionsDir, agent, '.claude-shared', 'projects');
    const out: string[] = [];
    let projects: string[];
    try {
      projects = fs.readdirSync(root);
    } catch {
      return out;
    }
    for (const project of projects) {
      try {
        for (const name of fs.readdirSync(path.join(root, project))) {
          if (name.endsWith('.jsonl')) out.push(path.join(root, project, name));
        }
      } catch {
        // Not a folder.
      }
    }
    return out;
  }

  private readNew(file: string, size: number): string[] {
    let cursor = this.cursors.get(file);
    let skipFirst = false;
    if (!cursor) {
      const start = Math.max(0, size - BOOTSTRAP_BYTES);
      cursor = { offset: start, rest: '' };
      skipFirst = start > 0;
      this.cursors.set(file, cursor);
    }
    if (size < cursor.offset) cursor.offset = 0; // Rewritten from scratch.
    if (size === cursor.offset) return [];
    const length = Math.min(size - cursor.offset, READ_MAX_BYTES);
    const buf = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, length, cursor.offset);
    } finally {
      fs.closeSync(fd);
    }
    cursor.offset += length;
    const lines = (cursor.rest + buf.toString('utf8')).split('\n');
    cursor.rest = lines.pop() ?? '';
    if (skipFirst) lines.shift();
    return lines.filter((l) => l.trim());
  }

  /** Read what was added since the last call. */
  poll(agents: string[], now: number, resolveTo: (agent: string, name: string) => string | null = () => null): void {
    const since = now - this.windowMs;
    for (const agent of agents) {
      for (const file of this.transcripts(agent)) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(file);
        } catch {
          continue;
        }
        if (stat.mtimeMs < since && !this.cursors.has(file)) continue;
        let lines: string[];
        try {
          lines = this.readNew(file, stat.size);
        } catch {
          continue;
        }
        for (const line of lines) {
          const parsed = parseTranscriptLine(line, agent, (name) => resolveTo(agent, name));
          const before = this.context.get(agent);
          if (parsed.context && parsed.context.t >= (before?.t ?? 0)) {
            // A reading that only read the cache keeps the lifetime seen on the last write.
            const ttl = parsed.context.cacheTtlMs ?? before?.cacheTtlMs;
            const reading = { ...parsed.context, transcript: path.basename(file, '.jsonl') };
            this.context.set(agent, ttl ? { ...reading, cacheTtlMs: ttl } : reading);
          }
          this.feed.push(...parsed.feed);
          this.files.push(...parsed.files);
        }
      }
    }
    this.feed = this.feed
      .filter((f) => f.t >= since)
      .sort((a, b) => a.t - b.t)
      .slice(-FEED_KEPT);
    this.files = this.files
      .filter((f) => f.t >= since)
      .sort((a, b) => a.t - b.t)
      .slice(-FILES_KEPT);
  }
}
