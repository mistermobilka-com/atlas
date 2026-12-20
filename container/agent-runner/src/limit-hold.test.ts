import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { initTestSessionDb, closeSessionDb } from './mailbox/sqlite/connection.js';
import type { MessageInRow } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { GENERIC_FAILURE_NOTICE, type RoutingContext } from './formatter.js';
import { limitHoldPath, resetOf, writeLimitHold, type LimitHold, UNKNOWN_RESET_MS } from './limit-hold.js';
import { processQuery } from './poll-loop.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

let dir: string;
const savedHeartbeat = process.env.NANOCLAW_HEARTBEAT_PATH;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-hold-'));
  process.env.NANOCLAW_HEARTBEAT_PATH = path.join(dir, '.heartbeat');
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
  if (savedHeartbeat === undefined) delete process.env.NANOCLAW_HEARTBEAT_PATH;
  else process.env.NANOCLAW_HEARTBEAT_PATH = savedHeartbeat;
});

function row(id: string, content: object, over: Partial<MessageInRow> = {}): MessageInRow {
  return {
    id,
    seq: 1,
    kind: 'chat',
    timestamp: '2026-12-16T10:00:00Z',
    status: 'processing',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: 'telegram:1',
    channel_type: 'telegram',
    thread_id: null,
    content: JSON.stringify(content),
    source_session_id: null,
    on_wake: 0,
    ...over,
  };
}

const readHold = (): LimitHold | null =>
  fs.existsSync(limitHoldPath()) ? (JSON.parse(fs.readFileSync(limitHoldPath(), 'utf8')) as LimitHold) : null;

const ROUTING: RoutingContext = {
  platformId: 'telegram:1',
  channelType: 'telegram',
  threadId: null,
  inReplyTo: 'm1',
  taskRun: false,
};

function query(events: ProviderEvent[], throwAfter?: Error): AgentQuery {
  async function* gen(): AsyncGenerator<ProviderEvent> {
    for (const e of events) yield e;
    if (throwAfter) throw throwAfter;
  }
  return { push: () => {}, end: () => {}, events: gen(), abort: () => {} };
}

describe('writeLimitHold', () => {
  it('holds wake rows with route, sender and text; skips context and echoes', () => {
    const now = 1_000_000;
    const n = writeLimitHold(
      [
        row('m1', { sender: 'Owner', text: 'do it' }),
        row('m2', { text: 'ctx' }, { trigger: 0 }),
        row('m3', { text: 'echo' }, { channel_type: 'session-echo' }),
        row(
          'a1',
          { sender: 'Lead', text: 'build' },
          { channel_type: 'agent', platform_id: 'ag-x', source_session_id: 's-x' },
        ),
      ],
      'Rate limit [five_hour]',
      now,
    );
    expect(n).toBe(2);
    const hold = readHold()!;
    expect(hold.items.map((i) => i.messageId)).toEqual(['m1', 'a1']);
    expect(hold.items[0]).toMatchObject({ sender: 'Owner', text: 'do it', attempts: 0 });
    expect(hold.items[1].route).toMatchObject({
      channelType: 'agent',
      platformId: 'ag-x',
      sourceSessionId: 's-x',
      inReplyTo: 'a1',
    });
    expect(hold.resetsAt).toBe(now + UNKNOWN_RESET_MS);
    expect(hold.window).toBe('five_hour');
  });

  it('takes the reset from the rejected window of the limit state', () => {
    const now = 1_000_000;
    fs.writeFileSync(
      path.join(dir, '.rate-limit.json'),
      JSON.stringify({
        windows: {
          five_hour: { status: 'rejected', resetsAt: now + 5000 },
          seven_day: { status: 'allowed', resetsAt: now + 9_000_000 },
        },
      }),
    );
    expect(resetOf('Rate limit', now, path.join(dir, '.rate-limit.json'))).toEqual({
      resetsAt: now + 5000,
      window: 'five_hour',
    });
  });

  it('appends to an existing hold, dedupes by id and carries attempts', () => {
    writeLimitHold([row('m1', { text: 'a', atlasLimitResume: { attempts: 2 } })], 'Rate limit', 1000);
    writeLimitHold([row('m1', { text: 'a' }), row('m2', { text: 'b' })], 'Rate limit', 2000);
    const hold = readHold()!;
    expect(hold.items.map((i) => i.messageId)).toEqual(['m1', 'm2']);
    expect(hold.items[0].attempts).toBe(2);
    expect(hold.attempts).toBe(2);
    expect(hold.createdAt).toBe(1000);
  });

  it('holds a task run with its series', () => {
    writeLimitHold([row('t1', { prompt: 'daily' }, { kind: 'task', series_id: 'daily-1' })], 'Rate limit', 1);
    expect(readHold()!.items[0]).toMatchObject({ text: 'daily', route: { taskRun: true, seriesId: 'daily-1' } });
  });
});

describe('processQuery and the window limit', () => {
  const rows = [row('m1', { sender: 'Owner', text: 'hello' })];

  it('a rate_limit failure writes a hold and sends no failure notice', async () => {
    await processQuery(
      query([
        { type: 'error', message: 'Rate limit [five_hour]', retryable: false, classification: 'rate_limit' },
        { type: 'result', text: '', isError: true },
      ]),
      ROUTING,
      ['m1'],
      'claude',
      undefined,
      'prompt',
      undefined,
      false,
      undefined,
      rows,
    );
    expect(readHold()!.items.map((i) => i.messageId)).toEqual(['m1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('a thrown query after a rate_limit event holds and sends no notice', async () => {
    try {
      await processQuery(
        query(
          [{ type: 'error', message: 'Rate limit [five_hour]', retryable: false, classification: 'rate_limit' }],
          new Error('boom'),
        ),
        ROUTING,
        ['m1'],
        'claude',
        undefined,
        'prompt',
        undefined,
        false,
        undefined,
        rows,
      );
    } catch {
      // expected
    }
    expect(readHold()!.items.map((i) => i.messageId)).toEqual(['m1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('a quota failure is not held and keeps its notice', async () => {
    await processQuery(
      query([
        { type: 'error', message: 'Out of credits', retryable: false, classification: 'quota' },
        { type: 'result', text: '', isError: true },
      ]),
      ROUTING,
      ['m1'],
      'claude',
      undefined,
      'prompt',
      undefined,
      false,
      undefined,
      rows,
    );
    expect(readHold()).toBeNull();
    expect(getUndeliveredMessages().map((r) => JSON.parse(r.content).text)).toEqual([GENERIC_FAILURE_NOTICE]);
  });

  it('another error is not held', async () => {
    await processQuery(
      query([{ type: 'result', text: '', isError: true }]),
      ROUTING,
      ['m1'],
      'claude',
      undefined,
      'prompt',
      undefined,
      false,
      undefined,
      rows,
    );
    expect(readHold()).toBeNull();
    expect(getUndeliveredMessages()).toHaveLength(1);
  });

  it('a rejected event on a turn that still succeeds holds nothing', async () => {
    await processQuery(
      query([
        { type: 'error', message: 'Rate limit [five_hour]', retryable: false, classification: 'rate_limit' },
        { type: 'result', text: '<internal>ok</internal>', isError: false },
      ]),
      ROUTING,
      ['m1'],
      'claude',
      undefined,
      'prompt',
      undefined,
      false,
      undefined,
      rows,
    );
    expect(readHold()).toBeNull();
  });
});
