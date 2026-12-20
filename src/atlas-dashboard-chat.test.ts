import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { InboundEvent } from './channels/adapter.js';
import {
  chatSocketPath,
  conversation,
  handleChatRequest,
  limitRows,
  readLimits,
  startDashboardChat,
  stopDashboardChat,
  stripInternal,
  type ChatDeps,
  type MailRow,
  type OwnerChat,
} from './atlas-dashboard-chat.js';

const CHAT: OwnerChat = {
  mgId: 'mg-owner',
  channel: 'telegram',
  platformId: 'telegram:42',
  instance: 'telegram',
  userId: 'telegram:42',
  name: 'Owner',
};

function deps(over: Partial<ChatDeps> = {}, current = 'main'): ChatDeps & { routed: InboundEvent[]; told: string[] } {
  let wired = current;
  const routed: InboundEvent[] = [];
  const told: string[] = [];
  return {
    routed,
    told,
    ownerChat: async () => CHAT,
    leads: async () => [
      { id: 'main', name: 'Assistant', key: 'main' },
      { id: 'nous', name: 'Nous', key: 'orchestrator' },
      { id: 'orb', name: 'Archon · Orbit CRM', key: 'orbit-archon' },
    ],
    currentAgent: async () => wired,
    switchTo: vi.fn(async (_chat: OwnerChat, lead: { id: string; name: string }) => {
      wired = lead.id;
      return [`You are now talking to ${lead.name}.`];
    }),
    tell: async (_chat, text) => {
      told.push(text);
    },
    route: async (event) => {
      routed.push(event);
    },
    mail: async () => ({ inbound: [], outbound: [], delivered: new Set<string>() }),
    limits: () => [],
    context: () => null,
    ...over,
  };
}

function row(id: string, over: Partial<MailRow> = {}): MailRow {
  return {
    id,
    timestamp: '2026-12-16T10:00:00.000Z',
    kind: 'chat',
    platform_id: CHAT.platformId,
    channel_type: 'telegram',
    content: JSON.stringify({ text: id }),
    ...over,
  };
}

describe('dashboard chat', () => {
  afterEach(async () => {
    await stopDashboardChat();
  });

  it('refuses unknown ops and bad requests', async () => {
    expect(await handleChatRequest({ op: 'drop' }, deps())).toMatchObject({ ok: false, status: 400 });
    expect(await handleChatRequest(null, deps())).toMatchObject({ ok: false, status: 400 });
    expect(await handleChatRequest([], deps())).toMatchObject({ ok: false, status: 400 });
  });

  it('accepts only leads', async () => {
    const d = deps();
    expect(await handleChatRequest({ op: 'send', agent: 'helper', text: 'hi' }, d)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await handleChatRequest({ op: 'history', agent: 'helper' }, d)).toMatchObject({ ok: false, status: 400 });
    expect(d.routed).toHaveLength(0);
    expect(d.told).toHaveLength(0);
  });

  it('checks the text length', async () => {
    const d = deps();
    for (const text of ['', '   ', 'x'.repeat(4001), 5]) {
      expect(await handleChatRequest({ op: 'send', agent: 'main', text }, d)).toMatchObject({
        ok: false,
        status: 400,
      });
    }
    expect(await handleChatRequest({ op: 'send', agent: 'main', text: 'x'.repeat(4000) }, d)).toMatchObject({
      ok: true,
    });
    expect(d.routed).toHaveLength(1);
  });

  it('does not switch when the chat is already with the agent', async () => {
    const d = deps();
    const res = await handleChatRequest({ op: 'send', agent: 'main', text: 'hello' }, d);
    expect(res).toEqual({ ok: true, switched: false, notice: null });
    expect(d.switchTo).not.toHaveBeenCalled();
    expect(d.told).toEqual(['🖥 You (dashboard): hello']);
    const event = d.routed[0];
    expect(event).toMatchObject({ channelType: 'telegram', instance: 'telegram', platformId: 'telegram:42' });
    const content = JSON.parse(event.message.content);
    expect(content).toMatchObject({ text: 'hello', senderId: 'telegram:42', author: { userId: 'telegram:42' } });
  });

  it('switches first when the chat is wired to another agent', async () => {
    const d = deps();
    const res = await handleChatRequest({ op: 'send', agent: 'orb', text: 'status?' }, d);
    expect(d.switchTo).toHaveBeenCalledWith(CHAT, { id: 'orb', name: 'Archon · Orbit CRM', key: 'orbit-archon' });
    expect(res).toEqual({ ok: true, switched: true, notice: 'You are now talking to Archon · Orbit CRM.' });
    expect(d.told).toEqual(['You are now talking to Archon · Orbit CRM.', '🖥 You (dashboard): status?']);
    expect(d.routed).toHaveLength(1);
  });

  it('does not route when the switch did not happen', async () => {
    const d = deps({ switchTo: vi.fn(async () => ['Switching failed.']) });
    const res = await handleChatRequest({ op: 'send', agent: 'nous', text: 'hi' }, d);
    expect(res).toMatchObject({ ok: false, status: 409 });
    expect(d.routed).toHaveLength(0);
  });

  it('builds the history of the owner chat without internal notes', async () => {
    const inbound = [
      row('o1', { kind: 'chat-sdk', timestamp: '2026-12-16T10:00:00.000Z' }),
      row('other-chat', { platform_id: 'telegram:7' }),
      row('from-agent', { channel_type: 'agent', platform_id: 'ag-x' }),
    ];
    const outbound = [
      row('a1', {
        timestamp: '2026-12-16 10:00:05',
        content: JSON.stringify({ text: 'Done.<internal>checked the build</internal>' }),
      }),
      row('a2', { content: JSON.stringify({ text: '<internal>only a note</internal>' }) }),
      row('not-delivered'),
    ];
    const msgs = conversation(inbound, outbound, new Set(['a1', 'a2']), CHAT, 10);
    expect(msgs).toEqual([
      { id: 'in:o1', t: Date.parse('2026-12-16T10:00:00.000Z'), from: 'owner', text: 'o1' },
      { id: 'out:a1', t: Date.parse('2026-12-16T10:00:05.000Z'), from: 'agent', text: 'Done.' },
    ]);
    expect(stripInternal('a <internal>x\ny</internal> b <internal>open')).toBe('a  b');
  });

  it('answers history with context', async () => {
    const d = deps({
      mail: async () => ({ inbound: [row('o1')], outbound: [], delivered: new Set<string>() }),
      context: () => ({ used: 200_000, value: 0.2 }),
    });
    const res = await handleChatRequest({ op: 'history', agent: 'nous', limit: 5 }, d);
    expect(res).toMatchObject({
      ok: true,
      agent: 'nous',
      current: false,
      messages: [{ id: 'in:o1', from: 'owner', text: 'o1' }],
      context: { used: 200_000, window: 1_000_000, share: 0.2 },
    });
  });

  it('gives limits with a known percentage only', async () => {
    expect(
      limitRows(
        [
          { type: 'five_hour', status: 'allowed', utilization: 0.14, resetsAt: 5, updatedAt: 1 },
          { type: 'seven_day', status: 'allowed', utilization: null, resetsAt: null, updatedAt: 1 },
          { type: 'seven_day_overage_included', status: 'allowed', utilization: 0.83, resetsAt: 50, updatedAt: 1 },
          { type: 'model:Fable', status: 'allowed', utilization: 0.08, resetsAt: 2, updatedAt: 1 },
        ],
        1,
      ),
    ).toEqual([
      { label: '5 hours', pct: 14, resetsAt: 5 },
      { label: 'Week Fable', pct: 8, resetsAt: 2 },
    ]);
    expect(await handleChatRequest({ op: 'state' }, deps())).toMatchObject({
      ok: true,
      channel: 'telegram',
      current: 'main',
      limits: [],
    });
  });

  it('answers 503 when no owner chat is configured', async () => {
    const d = deps({ ownerChat: async () => null });
    expect(await handleChatRequest({ op: 'state' }, d)).toMatchObject({ ok: false, status: 503 });
    expect(await handleChatRequest({ op: 'history', agent: 'main' }, d)).toMatchObject({ ok: false, status: 503 });
    expect(await handleChatRequest({ op: 'send', agent: 'main', text: 'hi' }, d)).toMatchObject({
      ok: false,
      status: 503,
    });
    expect(d.routed).toHaveLength(0);
  });

  it('compacts through the host and reports a refusal as 409', async () => {
    const ok = deps({ compact: async () => ({ ok: true, sessionId: 's-1' }) });
    expect(await handleChatRequest({ op: 'compact', agent: 'main' }, ok)).toEqual({
      ok: true,
      agent: 'main',
      sessionId: 's-1',
    });
    const busy = deps({ compact: async () => ({ ok: false, error: 'the agent is working' }) });
    expect(await handleChatRequest({ op: 'compact', agent: 'main' }, busy)).toMatchObject({ ok: false, status: 409 });
    expect(await handleChatRequest({ op: 'compact' }, ok)).toMatchObject({ ok: false, status: 400 });
  });

  it('reads plan limits from the sessions and a fresh host file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-limits-'));
    try {
      const sess = path.join(dir, 'v2-sessions', 'ag-1', 'sess-1');
      fs.mkdirSync(sess, { recursive: true });
      fs.writeFileSync(
        path.join(sess, '.rate-limit.json'),
        JSON.stringify({
          windows: {
            five_hour: { status: 'allowed', utilization: 0.5, resetsAt: 9, updatedAt: '2026-12-16T10:00:00Z' },
            seven_day: { status: 'allowed', updatedAt: '2026-12-16T10:00:00Z' },
          },
        }),
      );
      expect(readLimits(dir, 0).map((w) => [w.type, w.utilization])).toEqual([
        ['five_hour', 0.5],
        ['seven_day', null],
      ]);
      fs.writeFileSync(
        path.join(dir, 'plan-usage.json'),
        JSON.stringify({ checkedAt: 1000, windows: { seven_day: { utilization: 0.3, resetsAt: 77 } } }),
      );
      expect(readLimits(dir, 2000).find((w) => w.type === 'seven_day')).toMatchObject({
        utilization: 0.3,
        resetsAt: 77,
      });
      expect(readLimits(dir, 1000 + 16 * 60_000).find((w) => w.type === 'seven_day')?.utilization).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serves one JSON line per connection on a private socket', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dash-chat-'));
    await startDashboardChat(dir, deps());
    const sock = chatSocketPath(dir);
    expect(fs.statSync(sock).mode & 0o777).toBe(0o600);
    const reply = await new Promise<string>((resolve, reject) => {
      const c = net.createConnection(sock, () => c.write('{"op":"state"}\n'));
      let buf = '';
      c.on('data', (d) => (buf += d.toString()));
      c.on('end', () => resolve(buf));
      c.on('error', reject);
    });
    expect(JSON.parse(reply)).toMatchObject({ ok: true, current: 'main' });
    await stopDashboardChat();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
