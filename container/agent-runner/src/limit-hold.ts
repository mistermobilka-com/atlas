/**
 * Atlas layer: hold the work a turn could not do because of the subscription limit.
 *
 * When a turn fails on a window limit (the SDK's `rate_limit_event` with status `rejected`, classification
 * `rate_limit`; never `quota`, which means out of credits), the runner writes `.limit-hold.json` next to the
 * heartbeat: when the window resets and which messages the turn was handling, with their route and text. The host
 * (src/atlas-limit-resume.ts) re-delivers them into the same session after the reset. The messages stay acked as
 * before: the hold is the only source of truth for the retry. Message texts are never logged.
 */
import fs from 'fs';
import path from 'path';

import type { MessageInRow } from './db/messages-in.js';
import { isSessionEcho } from './formatter.js';
import { heartbeatPath } from './heartbeat.js';
import { rateLimitStatePath, type RateLimitState } from './rate-limit-state.js';

/** Content field the host sets on a re-delivered message: how many times it was resumed already. */
export const RESUME_FIELD = 'atlasLimitResume';
/** Used when neither the limit state nor the event says when the window resets. */
export const UNKNOWN_RESET_MS = 60 * 60 * 1000;

export interface HoldRoute {
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
  inReplyTo: string | null;
  taskRun?: boolean;
  /** For a message from another agent: the session its reply goes back to. */
  sourceSessionId?: string | null;
  /** For a task run: the series to run again. */
  seriesId?: string | null;
}

export interface HoldItem {
  messageId: string;
  kind: string;
  route: HoldRoute;
  sender: string | null;
  text: string;
  /** The original row content (JSON), so the host can re-deliver it as it was. */
  content: string;
  /** How many times this message was resumed already. */
  attempts: number;
}

export interface LimitHold {
  createdAt: number;
  resetsAt: number;
  window: string;
  attempts: number;
  items: HoldItem[];
  /** A test hold (written by hand): the host never messages the owner about it. */
  test?: boolean;
}

export function limitHoldPath(): string {
  return path.join(path.dirname(heartbeatPath()), '.limit-hold.json');
}

function parseContent(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** One held item from an inbound row. */
export function holdItemOf(row: MessageInRow): HoldItem {
  const content = parseContent(row.content);
  const author = content?.author as Record<string, unknown> | undefined;
  const resume = content?.[RESUME_FIELD] as Record<string, unknown> | undefined;
  const attempts = typeof resume?.attempts === 'number' && Number.isFinite(resume.attempts) ? resume.attempts : 0;
  const text = content ? (str(content.text) ?? str(content.prompt) ?? '') : row.content;
  return {
    messageId: row.id,
    kind: row.kind,
    route: {
      channelType: row.channel_type,
      platformId: row.platform_id,
      threadId: row.thread_id,
      inReplyTo: row.id,
      taskRun: row.kind === 'task' ? true : undefined,
      sourceSessionId: row.source_session_id ?? null,
      seriesId: row.kind === 'task' ? (row.series_id ?? row.id) : undefined,
    },
    sender: str(content?.sender) ?? str(content?.senderName) ?? str(author?.fullName) ?? null,
    text,
    content: row.content,
    attempts,
  };
}

/** Rows worth holding: real wake rows, not accumulated context or cross-session echoes. */
export function holdableRows(rows: MessageInRow[]): MessageInRow[] {
  return rows.filter((r) => r.trigger === 1 && !isSessionEcho(r) && r.kind !== 'system');
}

/**
 * When the rejected window resets and which window it is: the latest future reset among the rejected windows
 * of the limit state, else the reset named in the error message, else an hour from now.
 */
export function resetOf(
  errorMessage: string,
  now: number,
  stateFile: string = rateLimitStatePath(),
): { resetsAt: number; window: string } {
  let best: { resetsAt: number; window: string } | null = null;
  try {
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as RateLimitState;
    for (const [type, w] of Object.entries(state.windows ?? {})) {
      if (w?.status !== 'rejected' || typeof w.resetsAt !== 'number' || w.resetsAt <= now) continue;
      if (!best || w.resetsAt > best.resetsAt) best = { resetsAt: w.resetsAt, window: type };
    }
  } catch {
    // No limit state yet: fall back to the message.
  }
  if (best) return best;
  const window = /\[([^\]]+)\]/.exec(errorMessage)?.[1] ?? 'unknown';
  const named = /resets ([0-9T:.\-Z]+)\)/.exec(errorMessage)?.[1];
  const parsed = named ? Date.parse(named) : NaN;
  return { resetsAt: Number.isFinite(parsed) && parsed > now ? parsed : now + UNKNOWN_RESET_MS, window };
}

function readHold(file: string): LimitHold | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as LimitHold;
    if (parsed && Array.isArray(parsed.items)) return parsed;
  } catch {
    // None yet, or unreadable: start a new one.
  }
  return null;
}

/**
 * Write (or extend) the hold for the rows of a turn stopped by the window limit. Items are deduped by message id;
 * an item already held keeps the higher attempt count. Returns the number of items held, 0 when nothing was
 * worth holding. Never throws.
 */
export function writeLimitHold(
  rows: MessageInRow[],
  errorMessage: string,
  now: number = Date.now(),
  file: string = limitHoldPath(),
  stateFile: string = rateLimitStatePath(),
): number {
  const fresh = holdableRows(rows).map(holdItemOf);
  if (fresh.length === 0) return 0;
  try {
    const { resetsAt, window } = resetOf(errorMessage, now, stateFile);
    const previous = readHold(file);
    const items: HoldItem[] = previous ? [...previous.items] : [];
    for (const item of fresh) {
      const known = items.findIndex((i) => i.messageId === item.messageId);
      if (known >= 0) items[known] = { ...item, attempts: Math.max(item.attempts, items[known].attempts) };
      else items.push(item);
    }
    const hold: LimitHold = {
      createdAt: previous?.createdAt ?? now,
      resetsAt: previous && previous.resetsAt > resetsAt ? previous.resetsAt : resetsAt,
      window: previous && previous.resetsAt > resetsAt ? previous.window : window,
      attempts: items.reduce((max, i) => Math.max(max, i.attempts), 0),
      items,
    };
    if (previous?.test) hold.test = true;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(hold)}\n`);
    fs.renameSync(tmp, file);
    return fresh.length;
  } catch (err) {
    console.error(`[limit-hold] could not write the hold: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}
