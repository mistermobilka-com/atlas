import { describe, expect, it } from 'vitest';

import { AUTO_MIN_TOKENS, autoCompactDue, compactRefusal, pickSession } from './atlas-compact.js';
import type { LiveAgent } from './atlas-live.js';
import type { Session } from './types.js';

const NOW = 100_000_000;

function agent(over: Partial<LiveAgent> = {}): LiveAgent {
  return {
    id: 'ag-1',
    name: 'Tekton',
    project: null,
    model: null,
    role: 'member',
    state: 'sleep',
    tool: null,
    folder: 'x',
    lead: false,
    cluster: null,
    billing: 'subscription',
    contextUsed: 200_000,
    cacheUntil: NOW + 4 * 60_000,
    ...over,
  };
}

function session(id: string, lastActive: string): Session {
  return {
    id,
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: lastActive,
    created_at: '2026-01-01T00:00:00Z',
  };
}

describe('compact refusal', () => {
  it('refuses while paused, working, held by the limit or just compacted', () => {
    expect(compactRefusal(agent(), false, NOW, undefined)).toBeNull();
    expect(compactRefusal(undefined, false, NOW, undefined)).toBe('unknown agent');
    expect(compactRefusal(agent(), true, NOW, undefined)).toBe('Atlas is paused');
    expect(compactRefusal(agent({ state: 'tool' }), false, NOW, undefined)).toMatch(/working/);
    expect(compactRefusal(agent({ state: 'paused' }), false, NOW, undefined)).toMatch(/limit/);
    expect(compactRefusal(agent(), false, NOW, { at: NOW - 60_000 })).toMatch(/just/);
    expect(compactRefusal(agent(), false, NOW, { at: NOW - 10 * 60_000 })).toBeNull();
  });
});

describe('auto-compact', () => {
  it('fires for an idle subscription agent with a big context 5 minutes before the cache expires', () => {
    expect(autoCompactDue(agent(), NOW - 56 * 60_000, NOW, undefined)).toBe(true);
  });

  it('waits until the cache is close to expiring, and not when it is gone or nearly gone', () => {
    expect(autoCompactDue(agent({ cacheUntil: NOW + 20 * 60_000 }), 1, NOW, undefined)).toBe(false);
    expect(autoCompactDue(agent({ cacheUntil: NOW + 10_000 }), 1, NOW, undefined)).toBe(false);
    expect(autoCompactDue(agent({ cacheUntil: null }), 1, NOW, undefined)).toBe(false);
  });

  it('skips small contexts, API agents, working agents and repeats on the same reading', () => {
    expect(autoCompactDue(agent({ contextUsed: AUTO_MIN_TOKENS - 1 }), 1, NOW, undefined)).toBe(false);
    expect(autoCompactDue(agent({ billing: 'api' }), 1, NOW, undefined)).toBe(false);
    expect(autoCompactDue(agent({ state: 'think' }), 1, NOW, undefined)).toBe(false);
    expect(autoCompactDue(agent(), 5, NOW, { readingT: 5 })).toBe(false);
    expect(autoCompactDue(agent(), 6, NOW, { readingT: 5 })).toBe(true);
  });

  it('follows the configured lead time and minimum size', () => {
    const tuning = { leadMs: 10 * 60_000, minTokens: 300_000 };
    expect(
      autoCompactDue(agent({ cacheUntil: NOW + 8 * 60_000, contextUsed: 400_000 }), 1, NOW, undefined, tuning),
    ).toBe(true);
    expect(autoCompactDue(agent({ cacheUntil: NOW + 8 * 60_000 }), 1, NOW, undefined, tuning)).toBe(false);
  });
});

describe('session to compact', () => {
  it('takes the session running the conversation, else the latest active one', () => {
    const a = session('sess-a', '2026-12-18T10:00:00Z');
    const b = session('sess-b', '2026-12-18T12:00:00Z');
    const cont = (s: Session) => (s.id === 'sess-a' ? 'conv-1' : 'conv-2');
    expect(pickSession([a, b], 'conv-1', cont)?.id).toBe('sess-a');
    expect(pickSession([a, b], 'conv-9', cont)?.id).toBe('sess-b');
    expect(pickSession([a, b], undefined, cont)?.id).toBe('sess-b');
    expect(pickSession([], 'conv-1', cont)).toBeNull();
  });
});
