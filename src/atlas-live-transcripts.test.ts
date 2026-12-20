import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { cleanText, maskSecrets, parseTranscriptLine, TranscriptTail } from './atlas-live-transcripts.js';

const line = (content: unknown[], usage?: Record<string, unknown>, timestamp = '2026-12-15T10:00:00.000Z') =>
  JSON.stringify({ type: 'assistant', timestamp, message: { role: 'assistant', content, usage } });

describe('masking secrets', () => {
  it('hides tokens and keys', () => {
    const fake = {
      anthropic: 'sk-ant-' + 'oat01-AbCdEf123456789',
      github: 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2',
      pat: 'github_pat_' + '11ABCDEFG0123456789_abcdefghij',
      bot: '1234567890:' + 'AAH-abcdefghijklmnopqrstuvwxyz123456',
    };
    for (const secret of Object.values(fake)) expect(maskSecrets(`x ${secret} y`)).toBe('x ••• y');
    expect(maskSecrets('Authorization: Bearer abc.def-123456789')).toBe('Authorization: Bearer •••');
    expect(maskSecrets('password=hunter22 ok')).toBe('password=••• ok');
    expect(maskSecrets('sha ' + 'a'.repeat(40))).toBe('sha •••');
  });

  it('leaves paths and plain words alone', () => {
    const p = '/workspace/extra/polis/repos/field-app/src/components/MapPreviewPanel.tsx';
    expect(maskSecrets(p)).toBe(p);
    expect(maskSecrets('Fertig, PR offen: #12 — ça marche')).toBe('Fertig, PR offen: #12 — ça marche');
  });
});

describe('agent text', () => {
  it('drops internal blocks, joins lines and cuts long text', () => {
    expect(cleanText('Done.\n<internal>secret</internal>\nNext')).toBe('Done. Next');
    expect(cleanText('<internal>internal only</internal>')).toBe('');
    expect(cleanText('a'.repeat(10) + ' ' + 'é'.repeat(300))).toHaveLength(200);
  });
});

describe('one transcript line', () => {
  it('takes context, phrases, messages and files but not prompts', () => {
    const parsed = parseTranscriptLine(
      line(
        [
          { type: 'thinking', thinking: '' },
          { type: 'text', text: 'I will check the tests' },
          { type: 'tool_use', name: 'mcp__nanoclaw__send_message', input: { to: 'elenchos', text: 'answer ok' } },
          { type: 'tool_use', name: 'Read', input: { file_path: '/workspace/a.ts' } },
          { type: 'tool_use', name: 'Edit', input: { file_path: '/workspace/b.ts', old_string: 'x' } },
          { type: 'tool_use', name: 'Bash', input: { command: 'cat secret.txt' } },
        ],
        { input_tokens: 2, cache_creation_input_tokens: 98, cache_read_input_tokens: 99_900, output_tokens: 5 },
      ),
      'ag-1',
      (name) => (name === 'elenchos' ? 'ag-2' : null),
    );
    const t = Date.parse('2026-12-15T10:00:00.000Z');
    expect(parsed.context).toEqual({ t, value: 0.1, used: 100_000 });
    expect(parsed.feed).toEqual([
      { t, agent: 'ag-1', to: null, text: 'I will check the tests' },
      { t, agent: 'ag-1', to: 'ag-2', text: 'answer ok' },
    ]);
    expect(parsed.files).toEqual([
      { t, agent: 'ag-1', path: '/workspace/a.ts', op: 'read' },
      { t, agent: 'ag-1', path: '/workspace/b.ts', op: 'write' },
    ]);
    const tagged = parseTranscriptLine(
      line([{ type: 'text', text: 'Summary.\n<message to="owner">Done, PR #3</message>' }]),
      'ag-1',
      (name) => (name === 'owner' ? 'owner' : null),
    );
    expect(tagged.feed.map((f) => [f.to, f.text])).toEqual([
      ['owner', 'Done, PR #3'],
      [null, 'Summary.'],
    ]);
    const prompt = JSON.stringify({ type: 'user', message: { role: 'user', content: 'my password 123' } });
    expect(parseTranscriptLine(prompt, 'ag-1')).toEqual({ feed: [], files: [] });
  });
});

describe('following transcripts', () => {
  it('reads a compaction as the new, small context', () => {
    const parsed = parseTranscriptLine(
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-12-19T12:48:29.000Z',
        compactMetadata: { trigger: 'manual', preTokens: 348_381, postTokens: 12_038 },
      }),
      'ag-1',
      () => null,
    );
    expect(parsed.context).toEqual({
      t: Date.parse('2026-12-19T12:48:29.000Z'),
      value: 0.012038,
      used: 12_038,
      compacted: true,
    });
  });

  it('reads the prompt-cache lifetime from the cache write', () => {
    const hour = parseTranscriptLine(
      line([{ type: 'text', text: 'x' }], {
        input_tokens: 1,
        cache_creation_input_tokens: 10,
        cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 0 },
      }),
      'ag-1',
      () => null,
    );
    expect(hour.context?.cacheTtlMs).toBe(3_600_000);
    const read = parseTranscriptLine(
      line([{ type: 'text', text: 'x' }], { cache_read_input_tokens: 10 }),
      'ag-1',
      () => null,
    );
    expect(read.context?.cacheTtlMs).toBeUndefined();
  });

  it('reads only new lines and keeps the latest context', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tail-'));
    try {
      const dir = path.join(root, 'ag-1', '.claude-shared', 'projects', '-workspace-agent');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 's.jsonl');
      const now = Date.parse('2026-12-15T12:00:00.000Z');
      fs.writeFileSync(file, line([{ type: 'text', text: 'first' }], { input_tokens: 1000 }) + '\n');
      const tail = new TranscriptTail(root);
      tail.poll(['ag-1'], now);
      expect(tail.feed.map((f) => f.text)).toEqual(['first']);
      tail.poll(['ag-1'], now);
      expect(tail.feed).toHaveLength(1);
      fs.appendFileSync(
        file,
        line([{ type: 'text', text: 'second' }], { input_tokens: 5000 }, '2026-12-15T11:00:00.000Z') + '\n',
      );
      tail.poll(['ag-1'], now);
      expect(tail.feed.map((f) => f.text)).toEqual(['first', 'second']);
      expect(tail.context.get('ag-1')?.value).toBe(0.005);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
