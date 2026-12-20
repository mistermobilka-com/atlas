/**
 * Atlas layer: keep the subscription's rate-limit windows the SDK reports.
 *
 * The SDK emits `rate_limit_event` whenever the account's limit info changes: per window (five_hour,
 * seven_day, …) the status, how much of it is used and when it resets. The same numbers Claude Code's
 * `/usage` shows. These events carry a percentage only near a limit, so after a turn the runner also asks the SDK
 * for the data behind `/usage` (at most once a minute; an experimental SDK method, used only if present). Both are
 * written next to the heartbeat, where the host reads them (dashboard limit bars, limit holds). Nothing secret is
 * in them. Best-effort: a call or write that fails is dropped.
 */
import fs from 'fs';
import path from 'path';

import { heartbeatPath } from './heartbeat.js';

export interface RateLimitWindow {
  status: string | null;
  /** Share of the window used, 0..1; null when the SDK did not say. */
  utilization: number | null;
  /** Epoch ms when the window resets; null when unknown. */
  resetsAt: number | null;
  updatedAt: string;
}

export interface RateLimitState {
  windows: Record<string, RateLimitWindow>;
  /** What the last /usage call said, so the host can tell "no figure yet" from "this login gives none". */
  plan?: { available: boolean; subscription: string | null; checkedAt: string; error?: string };
}

export function rateLimitStatePath(): string {
  return path.join(path.dirname(heartbeatPath()), '.rate-limit.json');
}

function readState(file: string): RateLimitState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as RateLimitState;
    if (parsed && typeof parsed.windows === 'object' && parsed.windows) return parsed;
  } catch {
    // First write, or an unreadable file: start over.
  }
  return { windows: {} };
}

function writeState(state: RateLimitState, file: string): void {
  try {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
    fs.renameSync(tmp, file);
  } catch {
    // The workspace may be absent in tests; the limit display is best-effort.
  }
}

export function recordRateLimit(info: unknown, file: string = rateLimitStatePath(), now: Date = new Date()): void {
  if (!info || typeof info !== 'object') return;
  const raw = info as Record<string, unknown>;
  const type = typeof raw.rateLimitType === 'string' && raw.rateLimitType ? raw.rateLimitType : 'unknown';
  const state = readState(file);
  const previous = state.windows[type];
  const utilization = typeof raw.utilization === 'number' && Number.isFinite(raw.utilization) ? raw.utilization : null;
  let resetsAt: number | null = null;
  if (typeof raw.resetsAt === 'number' && Number.isFinite(raw.resetsAt)) {
    resetsAt = raw.resetsAt < 1e12 ? raw.resetsAt * 1000 : raw.resetsAt;
  }
  state.windows[type] = {
    status: typeof raw.status === 'string' ? raw.status : null,
    // An event without a figure keeps the last known one for the same window period.
    utilization: utilization ?? (previous && previous.resetsAt === resetsAt ? previous.utilization : null),
    resetsAt: resetsAt ?? previous?.resetsAt ?? null,
    updatedAt: now.toISOString(),
  };
  writeState(state, file);
}

/**
 * The `rate_limits` part of the SDK's /usage data: per window a percentage (0-100) and an ISO reset time.
 * Per-model weekly windows are kept as `model:<name>`. A window the plan does not report is left as it was.
 */
export function recordPlanUsage(limits: unknown, file: string = rateLimitStatePath(), now: Date = new Date()): void {
  if (!limits || typeof limits !== 'object') return;
  const raw = limits as Record<string, unknown>;
  const entries: Array<[string, unknown]> = Object.entries(raw).filter(
    ([key]) => key !== 'model_scoped' && key !== 'extra_usage',
  );
  if (Array.isArray(raw.model_scoped)) {
    for (const item of raw.model_scoped as Array<Record<string, unknown>>) {
      if (item && typeof item.display_name === 'string') entries.push([`model:${item.display_name}`, item]);
    }
  }
  const state = readState(file);
  let changed = false;
  for (const [type, value] of entries) {
    const w = value as { utilization?: unknown; resets_at?: unknown } | null;
    if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) continue;
    const reset = typeof w.resets_at === 'string' ? Date.parse(w.resets_at) : NaN;
    state.windows[type] = {
      status: state.windows[type]?.status ?? 'allowed',
      utilization: w.utilization / 100,
      resetsAt: Number.isNaN(reset) ? null : reset,
      updatedAt: now.toISOString(),
    };
    changed = true;
  }
  if (changed) writeState(state, file);
}

const PLAN_USAGE_EVERY_MS = 60_000;
let lastPlanUsageAt = 0;

type UsageMethod = (opts?: { skipBehaviors?: boolean }) => Promise<{ rate_limits?: unknown } | undefined>;

/** Asks a live SDK query for its /usage data, at most once a minute, and keeps the plan's windows. */
export async function refreshPlanUsage(
  query: unknown,
  file: string = rateLimitStatePath(),
  now: number = Date.now(),
): Promise<void> {
  if (now - lastPlanUsageAt < PLAN_USAGE_EVERY_MS) return;
  const method = (query as { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: UsageMethod } | null)
    ?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof method !== 'function') return;
  lastPlanUsageAt = now;
  let plan: NonNullable<RateLimitState['plan']>;
  try {
    const answer = (await method.call(query, { skipBehaviors: true })) as
      { rate_limits?: unknown; rate_limits_available?: unknown; subscription_type?: unknown } | undefined;
    recordPlanUsage(answer?.rate_limits, file, new Date(now));
    plan = {
      available: answer?.rate_limits_available === true,
      subscription: typeof answer?.subscription_type === 'string' ? answer.subscription_type : null,
      checkedAt: new Date(now).toISOString(),
    };
  } catch (err) {
    // Not available for this session or this SDK: the events above still count.
    plan = {
      available: false,
      subscription: null,
      checkedAt: new Date(now).toISOString(),
      error: String(err).slice(0, 200),
    };
  }
  const state = readState(file);
  state.plan = plan;
  writeState(state, file);
}

/** Tests only. */
export function resetPlanUsageThrottle(): void {
  lastPlanUsageAt = 0;
}
