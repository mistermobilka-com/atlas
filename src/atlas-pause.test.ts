import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { isAtlasPaused } from './atlas-pause.js';

describe('isAtlasPaused', () => {
  it('follows the pause file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-'));
    const file = path.join(dir, 'atlas-paused.json');
    expect(isAtlasPaused(undefined, file)).toBe(false);
    fs.writeFileSync(file, '{}');
    expect(isAtlasPaused(undefined, file)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(isAtlasPaused(undefined, file)).toBe(false);
  });

  it('lets listed sessions wake', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pause-'));
    const file = path.join(dir, 'atlas-paused.json');
    fs.writeFileSync(file, JSON.stringify({ allow: ['sess-a'] }));
    expect(isAtlasPaused('sess-a', file)).toBe(false);
    expect(isAtlasPaused('sess-b', file)).toBe(true);
    expect(isAtlasPaused(undefined, file)).toBe(true);
    fs.writeFileSync(file, 'not json');
    expect(isAtlasPaused('sess-a', file)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
