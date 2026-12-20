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

/**
 * Question ids an `ask_user_question` call in THIS process is waiting for right now. The tool runs
 * in the MCP server process and the poll loop in another, so the tool also writes
 * QUESTION_WAIT_KEY into session state (shared through outbound.db); the poll loop reads that.
 */
export const awaitingQuestions = new Set<string>();

export const QUESTION_TITLE_KEY = (questionId: string): string => `question-title:${questionId}`;
/** Session-state key: epoch ms until which an `ask_user_question` call waits for this answer. */
export const QUESTION_WAIT_KEY = (questionId: string): string => `question-wait:${questionId}`;

/** True while an `ask_user_question` call, in any process of this container, waits for the answer. */
export function isAwaited(
  questionId: string,
  awaiting: ReadonlySet<string>,
  stateOf: (key: string) => string | undefined,
  now: number = Date.now(),
): boolean {
  if (awaiting.has(questionId)) return true;
  const until = Number(stateOf(QUESTION_WAIT_KEY(questionId)) ?? 0);
  return Number.isFinite(until) && until > now;
}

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
 * `ask_user_question` is waiting for are left alone. `stateOf` reads session state by key.
 */
export function lateAnswers(
  rows: MessageInRow[],
  awaiting: ReadonlySet<string>,
  stateOf: (key: string) => string | undefined,
  now: number = Date.now(),
): MessageInRow[] {
  const out: MessageInRow[] = [];
  for (const row of rows) {
    if (row.kind !== 'system') continue;
    const r = parse(row.content);
    if (!r || r.type !== 'question_response' || !r.questionId) continue;
    if (isAwaited(r.questionId, awaiting, stateOf, now)) continue;
    const title = stateOf(QUESTION_TITLE_KEY(r.questionId));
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
