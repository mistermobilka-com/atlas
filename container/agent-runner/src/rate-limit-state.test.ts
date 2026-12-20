import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  recordPlanUsage,
  recordRateLimit,
  refreshPlanUsage,
  resetPlanUsageThrottle,
  type RateLimitState,
} from './rate-limit-state.js';

function file(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rate-limit-')), '.rate-limit.json');
}

const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')) as RateLimitState;

describe('rate-limit state', () => {
  it('keeps one entry per window, with the reset time in ms', () => {
    const f = file();
    recordRateLimit({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.42, resetsAt: 1_800_000_000 }, f);
    recordRateLimit({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.81 }, f);
    const state = read(f);
    expect(state.windows.five_hour).toMatchObject({
      status: 'allowed',
      utilization: 0.42,
      resetsAt: 1_800_000_000_000,
    });
    expect(state.windows.seven_day).toMatchObject({ status: 'allowed_warning', utilization: 0.81, resetsAt: null });
  });

  it('an event without a figure keeps the last one for the same period only', () => {
    const f = file();
    recordRateLimit({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.3, resetsAt: 100 }, f);
    recordRateLimit({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 100 }, f);
    expect(read(f).windows.five_hour.utilization).toBe(0.3);
    recordRateLimit({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 200 }, f);
    expect(read(f).windows.five_hour.utilization).toBeNull();
  });

  it('ignores what is not limit info and survives a broken file', () => {
    const f = file();
    fs.writeFileSync(f, 'not json');
    recordRateLimit(undefined, f);
    recordRateLimit({ status: 'rejected' }, f);
    expect(read(f).windows.unknown.status).toBe('rejected');
  });

  it("keeps the plan's /usage windows as fractions, per-model ones under model:", () => {
    const f = file();
    recordRateLimit({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1_800_000_000 }, f);
    recordPlanUsage(
      {
        five_hour: { utilization: 42, resets_at: '2026-12-14T20:10:00Z' },
        seven_day: { utilization: 18.5, resets_at: null },
        seven_day_opus: null,
        model_scoped: [{ display_name: 'Fable', utilization: 7, resets_at: null }],
        extra_usage: { is_enabled: false, utilization: null },
      },
      f,
    );
    const w = read(f).windows;
    expect(w.five_hour).toMatchObject({
      status: 'allowed',
      utilization: 0.42,
      resetsAt: Date.parse('2026-12-14T20:10:00Z'),
    });
    expect(w.seven_day.utilization).toBe(0.185);
    expect(w['model:Fable'].utilization).toBe(0.07);
    expect(w.seven_day_opus).toBeUndefined();
    expect(w.extra_usage).toBeUndefined();
  });

  it('asks the query at most once a minute and survives a failing call', async () => {
    resetPlanUsageThrottle();
    const f = file();
    let calls = 0;
    const query = {
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async (opts?: { skipBehaviors?: boolean }) => {
        calls++;
        expect(opts).toEqual({ skipBehaviors: true });
        return { rate_limits: { five_hour: { utilization: 10, resets_at: null } } };
      },
    };
    await refreshPlanUsage(query, f, 1_000_000);
    await refreshPlanUsage(query, f, 1_030_000);
    expect(calls).toBe(1);
    expect(read(f).windows.five_hour.utilization).toBe(0.1);
    await refreshPlanUsage(
      {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
          throw new Error('no');
        },
      },
      f,
      1_100_000,
    );
    await refreshPlanUsage({}, f, 1_200_000);
    expect(read(f).windows.five_hour.utilization).toBe(0.1);
  });
});
