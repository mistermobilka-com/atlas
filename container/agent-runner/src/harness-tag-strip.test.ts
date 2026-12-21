import { describe, expect, it } from 'bun:test';

import { stripHarnessTagArtifacts } from './harness-tag-strip.js';

describe('stripHarnessTagArtifacts', () => {
  it('strips a trailing run of harness tags, with or without attributes', () => {
    expect(stripHarnessTagArtifacts('Done.\n<invoke name="x">\n</invoke>')).toBe('Done.');
    expect(stripHarnessTagArtifacts('Done. <parameter   > </function_calls>  ')).toBe('Done.');
    expect(stripHarnessTagArtifacts('Done.<DISPATCH a="1" b=2>')).toBe('Done.');
  });

  it('leaves tags that are not at the end, and unknown tags', () => {
    expect(stripHarnessTagArtifacts('Use <invoke> here, then talk.')).toBe('Use <invoke> here, then talk.');
    expect(stripHarnessTagArtifacts('Done. <div>')).toBe('Done. <div>');
  });

  it('finishes fast on text built to make the pattern backtrack (CodeQL js/redos)', () => {
    const evil = '<invoke ' + ' ><invoke '.repeat(5000) + 'x';
    const started = performance.now();
    expect(stripHarnessTagArtifacts(evil)).toBe(evil);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
