/**
 * Atlas layer: answers to question cards that arrive after
 * `ask_user_question` stopped waiting.
 *
 * The tool polls inbound.db for its answer and acks it. When the owner presses a button later
 * (after the tool timed out, or after the container was replaced), the `question_response` row
 * stays pending for ever: the poll loop skips system rows, and the host keeps waking the session
 * for it (a container start every 30 minutes, doing nothing). Such a row is turned into an
 * ordinary chat message for the agent, under the same id, so the normal turn acks it and the
 * owner's late answer is not lost.
 */
import type { MessageInRow } from './db/messages-in.js';

/** Question ids an `ask_user_question` call is waiting for right now. */
export const awaitingQuestions = new Set<string>();

export const QUESTION_TITLE_KEY = (questionId: string): string => `question-title:${questionId}`;

interface QuestionResponse {
  type?: string;
  questionId?: string;
  selectedOption?: string;
}

function parse(content: string): QuestionResponse | null {
  try {
    const value = JSON.parse(content) as unknown;
    return value && typeof value === 'object' ? (value as QuestionResponse) : null;
  } catch {
    return null;
  }
}

/**
 * The late answers among pending rows, as chat rows to hand to the agent. Rows a running
 * `ask_user_question` is waiting for are left alone.
 */
export function lateAnswers(
  rows: MessageInRow[],
  awaiting: ReadonlySet<string>,
  titleOf: (questionId: string) => string | undefined,
): MessageInRow[] {
  const out: MessageInRow[] = [];
  for (const row of rows) {
    if (row.kind !== 'system') continue;
    const r = parse(row.content);
    if (!r || r.type !== 'question_response' || !r.questionId || awaiting.has(r.questionId)) continue;
    const title = titleOf(r.questionId);
    const about = title ? `your question "${title}"` : `your question card ${r.questionId}`;
    out.push({
      ...row,
      kind: 'chat',
      trigger: 1,
      content: JSON.stringify({
        text:
          `[Atlas] The owner answered ${about} after you had stopped waiting: "${r.selectedOption ?? ''}". ` +
          'Act on it now if it still applies; if it no longer does, say so in one line.',
      }),
    });
  }
  return out;
}
