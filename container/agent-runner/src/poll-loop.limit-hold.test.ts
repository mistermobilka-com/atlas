/**
 * Atlas layer: a turn stopped by the plan's window limit is held for the host to resume (limit-hold.ts) instead
 * of ending with a failure notice; any other failed turn still gets its notice.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { getPendingMessages } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { GENERIC_FAILURE_NOTICE } from './formatter.js';
import { limitHoldPath, type LimitHold } from './limit-hold.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

const ROUTING = { platformId: 'chan-1', channelType: 'discord', threadId: null, inReplyTo: 'm1' };
const RESET = '2099-01-01T00:00:00.000Z';

let dir: string;
let previousHeartbeat: string | undefined;

beforeEach(() => {
  initTestSessionDb();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-hold-loop-'));
  previousHeartbeat = process.env.NANOCLAW_HEARTBEAT_PATH;
  process.env.NANOCLAW_HEARTBEAT_PATH = path.join(dir, '.heartbeat');
});

afterEach(() => {
  closeSessionDb();
  if (previousHeartbeat === undefined) delete process.env.NANOCLAW_HEARTBEAT_PATH;
  else process.env.NANOCLAW_HEARTBEAT_PATH = previousHeartbeat;
  fs.rmSync(dir, { recursive: true, force: true });
});

function insertChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, trigger, on_wake, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 'chan-1', 'discord', 1, 0, ?)`,
    )
    .run(id, JSON.stringify({ sender: 'Owner', text }));
}

function queryOf(...events: ProviderEvent[]): AgentQuery {
  async function* stream(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 'sess-1' };
    for (const event of events) yield event;
  }
  return { push: () => {}, end: () => {}, events: stream(), abort: () => {} };
}

describe('turn stopped by the window limit', () => {
  it('holds the turn and sends no failure notice', async () => {
    insertChat('m1', 'build the page');
    const rows = getPendingMessages(true);
    const query = queryOf(
      {
        type: 'error',
        message: `Rate limit reached [five_hour] (resets ${RESET})`,
        retryable: false,
        classification: 'rate_limit',
      },
      { type: 'result', text: '', isError: true },
    );

    await processQuery(query, ROUTING, ['m1'], 'mock', undefined, 'prompt', undefined, false, undefined, rows);

    expect(getUndeliveredMessages()).toHaveLength(0);
    const hold = JSON.parse(fs.readFileSync(limitHoldPath(), 'utf8')) as LimitHold;
    expect(hold.window).toBe('five_hour');
    expect(hold.resetsAt).toBe(Date.parse(RESET));
    expect(hold.items.map((i) => [i.messageId, i.text])).toEqual([['m1', 'build the page']]);
  });

  it('still sends the notice for any other failure', async () => {
    insertChat('m1', 'build the page');
    const rows = getPendingMessages(true);
    const query = queryOf({ type: 'result', text: '', isError: true });

    await processQuery(query, ROUTING, ['m1'], 'mock', undefined, 'prompt', undefined, false, undefined, rows);

    expect(getUndeliveredMessages().map((m) => JSON.parse(m.content).text)).toEqual([GENERIC_FAILURE_NOTICE]);
    expect(fs.existsSync(limitHoldPath())).toBe(false);
  });
});
