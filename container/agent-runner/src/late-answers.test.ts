import { describe, expect, it } from 'bun:test';

import type { MessageInRow } from './db/messages-in.js';
import { lateAnswers } from './late-answers.js';

function row(id: string, kind: MessageInRow['kind'], content: unknown): MessageInRow {
  return {
    id,
    seq: 1,
    kind,
    timestamp: '2026-12-18T00:00:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    series_id: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    content: JSON.stringify(content),
    source_session_id: null,
    on_wake: 0,
  };
}

describe('lateAnswers', () => {
  const answer = row('qr-1', 'system', { type: 'question_response', questionId: 'q1', selectedOption: 'merge' });

  it('turns an answer nobody waits for into a chat row with the same id', () => {
    const out = lateAnswers([answer], new Set(), (id) => (id === 'q1' ? 'PR #5' : undefined));
    expect(out).toHaveLength(1);
    expect(out[0].id).toBe('qr-1');
    expect(out[0].kind).toBe('chat');
    expect(JSON.parse(out[0].content).text).toContain('"PR #5"');
    expect(JSON.parse(out[0].content).text).toContain('"merge"');
  });

  it('leaves an answer a running question waits for', () => {
    expect(lateAnswers([answer], new Set(['q1']), () => undefined)).toHaveLength(0);
  });

  it('ignores other rows', () => {
    const chat = row('c', 'chat', { text: 'hi' });
    const other = row('s', 'system', { type: 'cli_response', requestId: 'x' });
    const bad = { ...row('b', 'system', {}), content: 'not json' };
    expect(lateAnswers([chat, other, bad], new Set(), () => undefined)).toHaveLength(0);
  });

  it('names the card id when the title is unknown', () => {
    const out = lateAnswers([answer], new Set(), () => undefined);
    expect(JSON.parse(out[0].content).text).toContain('question card q1');
  });
});
