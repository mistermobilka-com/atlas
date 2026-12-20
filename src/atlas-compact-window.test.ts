import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compactWindowFor, contextLimitFor, ROTATE_BYTES_WITH_WINDOW } from './atlas-compact-window.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-'));
  file = path.join(dir, 'compact-windows.json');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('compactWindowFor', () => {
  it('returns the window set for the agent', () => {
    fs.writeFileSync(file, JSON.stringify({ 'ag-1': 400000 }));
    expect(compactWindowFor('ag-1', file)).toBe('400000');
    expect(compactWindowFor('ag-2', file)).toBeUndefined();
  });

  it('ignores a missing or broken file', () => {
    expect(compactWindowFor('ag-1', file)).toBeUndefined();
    fs.writeFileSync(file, '{not json');
    expect(compactWindowFor('ag-1', file)).toBeUndefined();
  });

  it('ignores values out of range or not whole numbers', () => {
    fs.writeFileSync(file, JSON.stringify({ a: 5000, b: 2_000_000, c: 123.5, d: '400000' }));
    for (const id of ['a', 'b', 'c', 'd']) expect(compactWindowFor(id, file)).toBeUndefined();
  });

  it('gives agents with their own window a larger transcript cap', () => {
    expect(Number(ROTATE_BYTES_WITH_WINDOW)).toBeGreaterThan(12 * 1024 * 1024);
  });

  it('gives the context limit: own window, else the install-wide one', () => {
    fs.writeFileSync(file, JSON.stringify({ 'ag-1': 400000 }));
    expect(contextLimitFor('ag-1', file)).toBe(400000);
    const before = process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '200000';
    expect(contextLimitFor('ag-2', file)).toBe(200000);
    if (before === undefined) delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
    else process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = before;
  });
});
