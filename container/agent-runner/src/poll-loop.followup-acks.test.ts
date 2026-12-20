import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { setContinuation } from './db/session-state.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

// Atlas layer (followup-acks.ts): a follow-up pushed into a live turn stays 'processing' until it is
// handled, so a container stopped mid-turn (no code runs on a stop) hands it back instead of losing it.

const CONTRACT = { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' } } as const;

function insertMessage(id: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in
       (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, 'chat', ?, 'pending', 1, 'channel-1', 'slack', NULL, ?)`,
    )
    .run(id, new Date().toISOString(), JSON.stringify({ text: id }));
}

function ackOf(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    { status: string } | undefined;
  return row?.status;
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for provider progress');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeEach(() => {
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1')`,
  );
});
afterEach(() => closeSessionDb());

describe('follow-up acks', () => {
  it('keeps a follow-up processing during the turn and completes it with its result', async () => {
    insertMessage('request-a');
    setContinuation('mock', 'previous-session');
    const controller = new AbortController();
    const pushes: string[] = [];
    const seen: Record<string, string | undefined> = {};
    const provider: AgentProvider = {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: () => ({
        events: (async function* (): AsyncGenerator<ProviderEvent> {
          yield { type: 'init', continuation: 'sess-1' };
          yield { type: 'activity' };
          insertMessage('request-b');
          await waitFor(() => pushes.length === 1);
          // The agent is still busy: a stop here must hand request-b back, so it is not completed yet.
          seen.duringA = ackOf('request-b');
          yield { type: 'text', text: '<message to="main">A done</message>' };
          yield { type: 'result', text: '' };
          seen.afterA = ackOf('request-b');
          yield { type: 'activity' };
          yield { type: 'text', text: '<message to="main">B done</message>' };
          yield { type: 'result', text: '' };
          seen.afterB = ackOf('request-b');
          controller.abort();
        })(),
        push: (prompt) => pushes.push(prompt),
        end: () => {},
        abort: () => {},
      }),
    };
    await runPollLoop({
      provider,
      providerContract: CONTRACT,
      providerName: 'mock',
      cwd: '/workspace/agent',
      signal: controller.signal,
    });
    expect(seen.duringA).toBe('processing');
    expect(seen.afterA).toBe('processing'); // its own turn has not answered yet
    expect(seen.afterB).toBe('completed');
    expect(ackOf('request-a')).toBe('completed');
  });

  it('completes a follow-up still open when the query ends with the runner alive', async () => {
    insertMessage('request-a');
    setContinuation('mock', 'previous-session');
    const controller = new AbortController();
    const pushes: string[] = [];
    let during: string | undefined;
    const provider: AgentProvider = {
      registerMemorySessionHook: () => {},
      isSessionInvalid: () => false,
      query: () => ({
        events: (async function* (): AsyncGenerator<ProviderEvent> {
          yield { type: 'init', continuation: 'sess-1' };
          insertMessage('request-b');
          await waitFor(() => pushes.length === 1);
          during = ackOf('request-b');
          // Folded into this turn: one result for both inputs, then the stream ends.
          yield { type: 'text', text: '<message to="main">A and B done</message>' };
          yield { type: 'result', text: '' };
          controller.abort();
        })(),
        push: (prompt) => pushes.push(prompt),
        end: () => {},
        abort: () => {},
      }),
    };
    await runPollLoop({
      provider,
      providerContract: CONTRACT,
      providerName: 'mock',
      cwd: '/workspace/agent',
      signal: controller.signal,
    });
    expect(during).toBe('processing');
    expect(ackOf('request-b')).toBe('completed');
  });
});
