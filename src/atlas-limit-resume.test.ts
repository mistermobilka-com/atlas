import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_HOLD_AGE_MS,
  RESUME_DELAY_MS,
  STAGGER_MS,
  groupNames,
  limitNotice,
  orderHolds,
  scanOnce,
  type AgentInfo,
  type FoundHold,
  type HoldItem,
  type LimitHold,
  type ResumeDeps,
  type ResumeMessage,
} from './atlas-limit-resume.js';

const RESET = Date.UTC(2026, 11, 16, 18, 0); // 19:00 in Berlin
const TZ = 'Europe/Berlin';

let root: string;

function item(id: string, over: Partial<HoldItem> = {}): HoldItem {
  return {
    messageId: id,
    kind: 'chat-sdk',
    route: { channelType: 'telegram', platformId: 'telegram:1', threadId: null, inReplyTo: id },
    sender: 'Owner',
    text: `text of ${id}`,
    content: JSON.stringify({ text: `text of ${id}`, sender: 'Owner', senderId: '1' }),
    attempts: 0,
    ...over,
  };
}

function writeHold(agent: string, session: string, hold: Partial<LimitHold>): string {
  const dir = path.join(root, agent, session);
  fs.mkdirSync(dir, { recursive: true });
  const full: LimitHold = {
    createdAt: RESET - 3_600_000,
    resetsAt: RESET,
    window: 'five_hour',
    attempts: 0,
    items: [],
    ...hold,
  };
  fs.writeFileSync(path.join(dir, '.limit-hold.json'), JSON.stringify(full));
  return dir;
}

const AGENTS = new Map<string, AgentInfo>([
  ['ag-orch', { folder: 'orchestrator', name: 'Orchestrator', group: null, lead: false, orchestrator: true }],
  ['ag-personal', { folder: 'personal', name: 'Assistant', group: null, lead: false, personal: true }],
  ['ag-archon', { folder: 'docs-archon', name: 'Archon', group: 'Docs', lead: true }],
  ['ag-dev1', { folder: 'web-dev1', name: 'Dev 1', group: 'Website', lead: false }],
  ['ag-dev2', { folder: 'web-dev2', name: 'Dev 2', group: 'Website', lead: false }],
]);

function deps(now: number) {
  const told: string[] = [];
  const delivered: { agent: string; session: string; message: ResumeMessage }[] = [];
  const reruns: { agent: string; session: string; series: string; content: string | null }[] = [];
  const woke: string[] = [];
  const slept: number[] = [];
  const order: string[] = [];
  const d: ResumeDeps = {
    sessionsDir: root,
    stateFile: path.join(root, '..', `state-${path.basename(root)}.json`),
    now: () => now,
    timeZone: TZ,
    sleep: async (ms) => {
      slept.push(ms);
    },
    agents: async () => AGENTS,
    tell: async (text) => {
      told.push(text);
    },
    deliver: async (agent, session, message) => {
      delivered.push({ agent, session, message });
      order.push(agent);
    },
    rerunTask: async (agent, session, series, content) => {
      reruns.push({ agent, session, series, content });
      order.push(agent);
    },
    wake: async (session) => {
      woke.push(session);
      return true;
    },
  };
  return { d, told, delivered, reruns, woke, slept, order };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'limit-resume-'));
});

describe('limit resume', () => {
  it("words the owner notice in the owner's time zone", () => {
    expect(limitNotice('five_hour', RESET, RESET - 3_600_000, TZ)).toBe(
      '⏸ Subscription limit reached (5 hours). Agents pause and resume by themselves at 19:00 (Europe/Berlin).',
    );
    expect(limitNotice('seven_day', RESET + 3 * 86_400_000, RESET - 3_600_000, TZ)).toContain('at 19:00 on 19 Dec');
    expect(limitNotice('five_hour', RESET, RESET - 3_600_000, 'UTC')).toContain('at 18:00 (UTC)');
  });

  it('tells the owner once per window period', async () => {
    writeHold('ag-dev1', 's1', { items: [item('m1')] });
    writeHold('ag-dev2', 's2', { items: [item('m2')] });
    const a = deps(RESET - 600_000);
    await scanOnce(a.d);
    await scanOnce(a.d);
    expect(a.told).toEqual([
      '⏸ Subscription limit reached (5 hours). Agents pause and resume by themselves at 19:00 (Europe/Berlin).',
    ]);
    // A new period is a new message.
    writeHold('ag-dev1', 's3', { items: [item('m3')], resetsAt: RESET + 5 * 3_600_000 });
    await scanOnce(a.d);
    expect(a.told).toHaveLength(2);
    expect(a.delivered).toHaveLength(0);
  });

  it('does not resume before reset + delay', async () => {
    writeHold('ag-dev1', 's1', { items: [item('m1')] });
    const a = deps(RESET + RESUME_DELAY_MS - 1000);
    await scanOnce(a.d);
    expect(a.delivered).toHaveLength(0);
    expect(fs.existsSync(path.join(root, 'ag-dev1', 's1', '.limit-hold.json'))).toBe(true);
  });

  it('re-delivers the same text on the same route once, then removes the hold', async () => {
    const agentItem = item('a1', {
      kind: 'chat',
      route: { channelType: 'agent', platformId: 'ag-orch', threadId: 't', inReplyTo: 'a1', sourceSessionId: 'sess-n' },
      sender: 'Orchestrator',
      text: 'build it',
      content: JSON.stringify({ text: 'build it', sender: 'Orchestrator' }),
    });
    const dir = writeHold('ag-dev1', 's1', { items: [item('m1'), agentItem] });
    const a = deps(RESET + RESUME_DELAY_MS);
    const result = await scanOnce(a.d);
    expect(result.resumed).toEqual(['ag-dev1']);
    expect(a.delivered).toHaveLength(2);
    const [first, second] = a.delivered;
    expect(first).toMatchObject({ agent: 'ag-dev1', session: 's1' });
    expect(first.message).toMatchObject({
      id: 'm1-resume1',
      kind: 'chat-sdk',
      channelType: 'telegram',
      platformId: 'telegram:1',
      threadId: null,
    });
    const content = JSON.parse(first.message.content);
    expect(content.text).toMatch(
      /^\[Atlas\] Your previous turn was stopped by the subscription limit at 18:00 \(Europe\/Berlin\); /,
    );
    expect(content.text.split('\n')[1]).toBe('text of m1');
    expect(content.sender).toBe('Owner');
    expect(content.senderId).toBe('1');
    expect(content.atlasLimitResume).toEqual({ attempts: 1, originalId: 'm1' });
    expect(second.message).toMatchObject({ channelType: 'agent', platformId: 'ag-orch', sourceSessionId: 'sess-n' });
    expect(a.woke).toEqual(['s1']);
    expect(fs.existsSync(path.join(dir, '.limit-hold.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.limit-hold.done.json'))).toBe(true);
    expect(a.told).toEqual(['▶ Limit reset: 1 agent resumed (Website).']);
    // Nothing more on the next scan.
    await scanOnce(a.d);
    expect(a.delivered).toHaveLength(2);
  });

  it('does not stack resume lines and keeps the first id', async () => {
    const resumed = item('m1-resume1', {
      text: '[Atlas] Your previous turn was stopped by the subscription limit at 21:00; the limit has reset. Handle this message again, continuing where you stopped.\nhello',
      content: JSON.stringify({ text: 'x', atlasLimitResume: { attempts: 1, originalId: 'm1' } }),
      attempts: 1,
    });
    writeHold('ag-dev1', 's1', { items: [resumed] });
    const a = deps(RESET + RESUME_DELAY_MS);
    await scanOnce(a.d);
    const msg = a.delivered[0].message;
    expect(msg.id).toBe('m1-resume2');
    const text = JSON.parse(msg.content).text as string;
    expect(text.split('\n')).toHaveLength(2);
    expect(text.split('\n')[1]).toBe('hello');
  });

  it('re-runs a held task', async () => {
    writeHold('ag-dev1', 's1', {
      items: [
        item('t1', {
          kind: 'task',
          route: {
            channelType: null,
            platformId: null,
            threadId: null,
            inReplyTo: 't1',
            taskRun: true,
            seriesId: 'daily',
          },
          content: JSON.stringify({ prompt: 'daily', script: null }),
        }),
      ],
    });
    const a = deps(RESET + RESUME_DELAY_MS);
    await scanOnce(a.d);
    expect(a.delivered).toHaveLength(0);
    expect(a.reruns).toHaveLength(1);
    expect(a.reruns[0]).toMatchObject({ agent: 'ag-dev1', session: 's1', series: 'daily' });
    expect(JSON.parse(a.reruns[0].content!)).toMatchObject({ prompt: 'daily', atlasLimitResume: { attempts: 1 } });
  });

  it('resumes leads first, one session every 20 s, and reports grouped by project', async () => {
    writeHold('ag-dev1', 's-d1', { items: [item('d1')] });
    writeHold('ag-personal', 's-h', { items: [item('h1')] });
    writeHold('ag-dev2', 's-d2', { items: [item('d2')] });
    writeHold('ag-archon', 's-a', { items: [item('a1')] });
    writeHold('ag-orch', 's-n', { items: [item('n1')] });
    const a = deps(RESET + RESUME_DELAY_MS);
    await scanOnce(a.d);
    expect(a.order.slice(0, 3)).toEqual(['ag-orch', 'ag-archon', 'ag-personal']);
    expect(a.order.slice(3).sort()).toEqual(['ag-dev1', 'ag-dev2']);
    expect(a.slept).toEqual([STAGGER_MS, STAGGER_MS, STAGGER_MS, STAGGER_MS]);
    expect(a.told).toEqual(['▶ Limit reset: 5 agents resumed (Website ×2, Orchestrator, Docs, Assistant).']);
  });

  it('orders by role', () => {
    const h = (agentGroupId: string): FoundHold => ({
      agentGroupId,
      sessionId: agentGroupId,
      dir: '',
      hold: { createdAt: 0, resetsAt: 0, items: [] },
    });
    expect(
      orderHolds([h('ag-dev1'), h('ag-personal'), h('ag-archon'), h('ag-orch')], AGENTS).map((x) => x.agentGroupId),
    ).toEqual(['ag-orch', 'ag-archon', 'ag-personal', 'ag-dev1']);
    expect(groupNames(['ag-dev1', 'ag-dev2', 'ag-orch'], AGENTS)).toBe('Website ×2, Orchestrator');
  });

  it('drops a message resumed 3 times and reports it', async () => {
    writeHold('ag-dev1', 's1', { items: [item('m1', { attempts: 3 }), item('m2', { attempts: 2 })] });
    const a = deps(RESET + RESUME_DELAY_MS);
    const result = await scanOnce(a.d);
    expect(a.delivered.map((d) => d.message.id)).toEqual(['m2-resume3']);
    expect(result.dropped).toBe(1);
    expect(a.told.some((t) => t.startsWith('⚠ Limit resume: 1 held message dropped (Website)'))).toBe(true);
  });

  it('drops holds older than 8 days and reports them', async () => {
    const now = RESET + MAX_HOLD_AGE_MS + 10_000;
    const dir = writeHold('ag-dev1', 's1', { items: [item('m1')], createdAt: RESET - 1000 });
    const a = deps(now);
    const result = await scanOnce(a.d);
    expect(result.dropped).toBe(1);
    expect(a.delivered).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, '.limit-hold.dropped.json'))).toBe(true);
    expect(a.told).toHaveLength(1);
    expect(a.told[0]).toMatch(/^⚠ Limit resume: 1 held message dropped/);
  });

  it('a test hold never messages the owner but is still resumed', async () => {
    writeHold('ag-dev1', 's1', { items: [item('m1')], test: true });
    const before = deps(RESET - 600_000);
    await scanOnce(before.d);
    expect(before.told).toHaveLength(0);
    const after = deps(RESET + RESUME_DELAY_MS);
    await scanOnce(after.d);
    expect(after.delivered).toHaveLength(1);
    expect(after.told).toHaveLength(0);
  });

  it('keeps undelivered items held when a delivery fails', async () => {
    const dir = writeHold('ag-dev1', 's1', { items: [item('m1'), item('m2')] });
    const a = deps(RESET + RESUME_DELAY_MS);
    let calls = 0;
    a.d.deliver = async () => {
      calls++;
      if (calls === 2) throw new Error('db busy');
    };
    await scanOnce(a.d);
    const left = JSON.parse(fs.readFileSync(path.join(dir, '.limit-hold.json'), 'utf8')) as LimitHold;
    expect(left.items.map((i) => i.messageId)).toEqual(['m2']);
  });
});
