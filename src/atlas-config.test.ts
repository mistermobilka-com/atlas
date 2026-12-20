import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { _resetAtlasConfigForTesting, atlasConfig, DEFAULT_ROLES, defaultConfig, parseConfig } from './atlas-config.js';

afterEach(() => _resetAtlasConfigForTesting());

describe('atlas config', () => {
  it('has safe defaults: loopback, no owner chat, Greek role names', () => {
    const c = parseConfig(undefined);
    expect(c.timezone).toBe('UTC');
    expect(c.dashboard).toEqual({ bind: '127.0.0.1', port: 10260, allowedLogins: [], includePeopleInFeed: false });
    expect(c.owner).toBeNull();
    expect(c.roles).toEqual(DEFAULT_ROLES);
    expect(c.roles.orchestrator).toBe('Nous');
    expect(c.agents.orchestrator).toBe('orchestrator');
    expect(c.autoCompact).toEqual({ enabled: true, leadMinutes: 5, minTokens: 60_000 });
  });

  it('merges the file over the defaults and drops values of the wrong type', () => {
    const c = parseConfig({
      timezone: 'Europe/Berlin',
      dashboard: { bind: '0.0.0.0', port: 'x', allowedLogins: ['me@example.com', 5] },
      owner: { channel: 'telegram', platformId: 'telegram:1' },
      roles: { lead: 'Captain', tester: '' },
      agents: { personal: ['main'], apiKey: ['ag-1'] },
      autoCompact: { enabled: false, leadMinutes: 99 },
      poleisRoot: '/srv/projects',
    });
    expect(c.timezone).toBe('Europe/Berlin');
    expect(c.dashboard.bind).toBe('0.0.0.0');
    expect(c.dashboard.port).toBe(10260);
    expect(c.dashboard.allowedLogins).toEqual(['me@example.com']);
    expect(c.owner).toEqual({ channel: 'telegram', platformId: 'telegram:1', userId: null });
    expect(c.roles.lead).toBe('Captain');
    expect(c.roles.tester).toBe('Elenchos');
    expect(c.agents).toEqual({ orchestrator: 'orchestrator', personal: ['main'], people: [], apiKey: ['ag-1'] });
    expect(c.autoCompact).toEqual({ enabled: false, leadMinutes: 5, minTokens: 60_000 });
    expect(c.poleisRoot).toBe('/srv/projects');
  });

  it('ignores a bad time zone and an owner without a platform id', () => {
    const c = parseConfig({ timezone: 'Mars/Olympus', owner: { channel: 'telegram' } });
    expect(c.timezone).toBe('UTC');
    expect(c.owner).toBeNull();
  });

  it('reads the file and falls back to the defaults when it is missing or broken', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-config-'));
    try {
      const file = path.join(dir, 'atlas.config.json');
      expect(atlasConfig(file, 1)).toEqual(defaultConfig());
      fs.writeFileSync(file, JSON.stringify({ dashboard: { port: 9000 } }));
      _resetAtlasConfigForTesting();
      expect(atlasConfig(file, 2).dashboard.port).toBe(9000);
      fs.writeFileSync(file, '{broken');
      _resetAtlasConfigForTesting();
      expect(atlasConfig(file, 3).dashboard.port).toBe(10260);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
