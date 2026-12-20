import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  _resetAtlasLiveForTesting,
  appendHistory,
  buildClusters,
  contextFields,
  historyFile,
  isLeadFolder,
  limitHoldUntil,
  pruneHistory,
  recentFlows,
  recordFlow,
  roleOf,
  sessionState,
  stateChanges,
  strongest,
  teamSpecs,
} from './atlas-live.js';

describe('atlas live state', () => {
  beforeEach(() => _resetAtlasLiveForTesting());

  it('tells what a session is doing', () => {
    const now = 1_000_000;
    expect(sessionState(now, now - 5000, 0, null, false)).toBe('start');
    expect(sessionState(now, now - 200_000, 0, null, false)).toBe('idle');
    expect(sessionState(now, now - 60_000, now - 1000, null, false)).toBe('think');
    expect(sessionState(now, now - 60_000, now - 30_000, null, false)).toBe('idle');
    expect(sessionState(now, now - 60_000, now - 30_000, 'Bash', false)).toBe('tool');
    expect(sessionState(now, now - 60_000, now - 30_000, 'TodoWrite', false)).toBe('plan');
    expect(sessionState(now, now - 60_000, now - 1000, 'Bash', true)).toBe('error');
  });

  it('reads the reset time of a limit hold; paused ranks just below error', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-hold-'));
    expect(limitHoldUntil(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, '.limit-hold.json'), JSON.stringify({ resetsAt: 1234, items: [] }));
    expect(limitHoldUntil(dir)).toBe(1234);
    expect(strongest(['think', 'paused'])).toBe('paused');
    expect(strongest(['paused', 'error'])).toBe('error');
  });

  it('keeps the most telling state of several sessions', () => {
    expect(strongest([])).toBe('sleep');
    expect(strongest(['idle', 'think', 'start'])).toBe('think');
    expect(strongest(['tool', 'error'])).toBe('error');
  });

  const FIXED = { orchestrator: 'orchestrator', personal: ['main'], people: ['front-desk'] };

  it('gives each folder its role', () => {
    const poleis = new Map([['orbit', 'Orbit CRM']]);
    const leads = new Set(['research-lead']);
    const members = new Set(['researcher']);
    expect(roleOf('main', poleis, leads, members, FIXED)).toBe('personal');
    expect(roleOf('orchestrator', poleis, leads, members, FIXED)).toBe('manager');
    expect(roleOf('front-desk', poleis, leads, members, FIXED)).toBe('people');
    expect(roleOf('research-lead', poleis, leads, members, FIXED)).toBe('lead');
    expect(roleOf('researcher', poleis, leads, members, FIXED)).toBe('member');
    expect(roleOf('orbit-archon', poleis, leads, members, FIXED)).toBe('archon');
    expect(roleOf('orbit-elenchos', poleis, leads, members, FIXED)).toBe('helper');
    expect(roleOf('somebody', poleis, leads, members, FIXED)).toBe('member');
  });

  it('takes the longest project code that matches', () => {
    const poleis = new Map([
      ['field', 'Field'],
      ['field-app', 'Field App'],
    ]);
    expect(roleOf('field-app-archon', poleis, new Set(), new Set(), FIXED)).toBe('archon');
  });

  it('tells which folders the owner may chat with', () => {
    const leads = new Set(['research-lead']);
    for (const f of ['main', 'orchestrator', 'research-lead', 'orbit-archon']) {
      expect(isLeadFolder(f, leads, FIXED)).toBe(true);
    }
    for (const f of ['front-desk', 'researcher', 'orbit-elenchos', '-archon']) {
      expect(isLeadFolder(f, leads, FIXED)).toBe(false);
    }
  });

  it('groups projects and teams into clusters entered from the orchestrator', () => {
    const groups = [
      { id: 'nous', folder: 'orchestrator' },
      { id: 'main', folder: 'main' },
      { id: 'oa', folder: 'orbit-archon' },
      { id: 'oe', folder: 'orbit-elenchos' },
      { id: 'fa', folder: 'field-app-archon' },
      { id: 'rl', folder: 'research-lead' },
      { id: 'rs', folder: 'researcher' },
    ];
    const poleis = new Map([
      ['orbit', 'Orbit CRM'],
      ['field-app', 'Field App'],
      ['ghost', 'No lead'],
    ]);
    const teams = [
      { team: 'research', lead: 'research-lead', members: ['researcher', 'missing'] },
      { team: 'design', lead: 'nobody', members: ['x'] },
    ];
    const clusters = buildClusters(groups, poleis, teams, (code) => code === 'field-app', 'orchestrator');
    expect(clusters).toEqual([
      {
        id: 'polis:field-app',
        kind: 'polis',
        title: 'Field App',
        lead: 'fa',
        members: ['fa'],
        entry: 'nous',
        paused: true,
      },
      {
        id: 'polis:orbit',
        kind: 'polis',
        title: 'Orbit CRM',
        lead: 'oa',
        members: ['oa', 'oe'],
        entry: 'nous',
        paused: false,
      },
      {
        id: 'team:research',
        kind: 'team',
        title: 'Research',
        lead: 'rl',
        members: ['rl', 'rs'],
        entry: 'nous',
        paused: false,
      },
    ]);
  });

  it('reads the teams from their templates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teams-'));
    try {
      fs.writeFileSync(
        path.join(dir, 'research.json'),
        JSON.stringify({ team: 'research', lead: { folder: 'research-lead' }, members: [{ folder: 'researcher' }] }),
      );
      fs.writeFileSync(path.join(dir, 'broken.json'), '{');
      fs.writeFileSync(path.join(dir, 'nolead.json'), JSON.stringify({ team: 'x' }));
      expect(teamSpecs(dir)).toEqual([{ team: 'research', lead: 'research-lead', members: ['researcher'] }]);
      expect(teamSpecs(path.join(dir, 'missing'))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the last fifty hand-overs, never a message to oneself', () => {
    recordFlow('a', 'a');
    for (let i = 0; i < 60; i += 1) recordFlow('a', 'b', `m${i}`, i);
    const flows = recentFlows();
    expect(flows).toHaveLength(50);
    expect(flows[0]).toEqual({ id: 'm10', t: 10, from: 'a', to: 'b' });
  });

  it('writes state changes only when something changed', () => {
    const prev = new Map([
      ['a', { state: 'idle' as const, tool: null }],
      ['b', { state: 'tool' as const, tool: 'Bash' }],
    ]);
    const changes = stateChanges(
      prev,
      [
        { id: 'a', state: 'idle', tool: null },
        { id: 'b', state: 'tool', tool: 'Edit' },
        { id: 'c', state: 'start', tool: null },
      ],
      5,
    );
    expect(changes).toEqual([
      { t: 5, kind: 'state', agent: 'b', state: 'tool', tool: 'Edit' },
      { t: 5, kind: 'state', agent: 'c', state: 'start', tool: null },
    ]);
  });

  it('keeps history by UTC day and deletes old days', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hist-'));
    try {
      const t = Date.parse('2026-12-15T23:30:00.000Z');
      appendHistory({ t, kind: 'flow', from: 'a', to: 'b' }, dir);
      appendHistory({ t: t + 3_600_000, kind: 'flow', from: 'b', to: 'a' }, dir);
      expect(fs.readFileSync(historyFile(dir, t), 'utf8').trim().split('\n')).toHaveLength(1);
      expect(fs.existsSync(path.join(dir, 'history-2026-12-16.jsonl'))).toBe(true);
      fs.writeFileSync(path.join(dir, 'history-2026-12-10.jsonl'), '');
      fs.writeFileSync(path.join(dir, 'live.json'), '{}');
      pruneHistory(dir, Date.parse('2026-12-16T12:00:00.000Z'));
      expect(fs.readdirSync(dir).sort()).toEqual(['history-2026-12-15.jsonl', 'history-2026-12-16.jsonl', 'live.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('measures context against the agent limit and dates the cache', () => {
    const now = 10_000_000;
    const reading = { t: now - 600_000, value: 0.1, used: 100_000, cacheTtlMs: 3_600_000 };
    expect(contextFields('ag-1', 'subscription', now, reading, 400_000)).toEqual({
      context: 0.25,
      contextUsed: 100_000,
      contextLimit: 400_000,
      cacheUntil: now + 3_000_000,
    });
    // No lifetime seen: an API-key agent gets the 5-minute cache, which is gone after 10 minutes.
    expect(contextFields('ag-1', 'api', now, { ...reading, cacheTtlMs: undefined }, 165_000).cacheUntil).toBeNull();
    expect(contextFields('ag-1', 'subscription', now, { ...reading, used: 12_000, compacted: true }, 400_000)).toEqual({
      context: 0.03,
      contextUsed: 12_000,
      contextLimit: 400_000,
      cacheUntil: null,
    });
    expect(contextFields('ag-1', 'subscription', now, null, 165_000)).toEqual({
      context: null,
      contextUsed: null,
      contextLimit: 165_000,
      cacheUntil: null,
    });
  });
});
