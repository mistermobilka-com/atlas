import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { keyedAgents, modelLabel, polisTitles } from './atlas-models.js';

describe('atlas models', () => {
  it('labels Claude models', () => {
    expect(modelLabel('claude-opus-5-5')).toBe('Opus 5.5');
    expect(modelLabel('claude-sonnet-5')).toBe('Sonnet 5');
    expect(modelLabel('gpt-x')).toBe('gpt-x');
  });

  it('lists API-key agents from the config (ids or folders) and a credential file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'models-'));
    try {
      expect(keyedAgents(dir, [], new Map())).toEqual(new Set());
      const folders = new Map([
        ['ag-1', 'front-desk'],
        ['ag-2', 'main'],
      ]);
      expect(keyedAgents(dir, ['front-desk', 'ag-9'], folders)).toEqual(new Set(['ag-1', 'front-desk', 'ag-9']));
      fs.mkdirSync(path.join(dir, 'onecli'));
      fs.writeFileSync(path.join(dir, 'onecli', 'agent-credentials.json'), JSON.stringify({ agents: { 'ag-3': {} } }));
      expect(keyedAgents(dir, [], folders)).toEqual(new Set(['ag-3']));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads project titles from the templates', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poleis-'));
    try {
      fs.writeFileSync(path.join(dir, 'orbit.json'), JSON.stringify({ title: 'Orbit CRM' }));
      fs.writeFileSync(path.join(dir, 'field-app.json'), JSON.stringify({}));
      fs.writeFileSync(path.join(dir, 'broken.json'), '{');
      fs.writeFileSync(path.join(dir, 'archon.md'), '# role');
      expect([...polisTitles(dir)]).toEqual([
        ['broken', 'broken'],
        ['field-app', 'field-app'],
        ['orbit', 'Orbit CRM'],
      ]);
      expect(polisTitles(path.join(dir, 'missing')).size).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
