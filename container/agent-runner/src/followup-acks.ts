/**
 * Atlas layer: when a follow-up pushed into a live query counts as handled.
 *
 * Upstream acked a follow-up 'completed' the moment it was pushed. A container stopped mid-turn (an Atlas
 * pause, a restart, a crash) exits without running any code, so those messages were lost: the agent had not
 * read them yet and nothing handed them back. The opening batch survives a stop because it stays
 * 'processing' until its result, and the next container start clears the stale claim so the row is pending
 * again. Follow-ups now get the same treatment, and are completed when:
 *
 *   - a result arrives while their own turn is the one being answered (`take`), or
 *   - a result arrived after they were pushed and the query has been quiet for SETTLE_MS since (`settled`).
 *     Claude Code often folds a message pushed mid-turn into the running turn (a `queued_command`
 *     attachment) with no result of its own; this covers it. SETTLE_MS stays well under the host's idle
 *     ceiling (30 min), so an idle container reaped by the host never has a claim left to hand back twice.
 *   - the query ends with the runner alive (`takeAll` in poll-loop's `finally`).
 */
export const FOLLOW_UP_SETTLE_MS = 5 * 60 * 1000;

export class FollowUpAcks {
  private readonly pushedAt = new Map<string, number>();
  private lastActivityAt = 0;
  private lastResultAt = 0;

  constructor(private readonly settleMs: number = FOLLOW_UP_SETTLE_MS) {}

  get size(): number {
    return this.pushedAt.size;
  }

  /** Follow-ups just pushed into the query (claimed 'processing'). */
  add(ids: string[], now: number = Date.now()): void {
    for (const id of ids) this.pushedAt.set(id, now);
  }

  /** Any provider event: thinking, tool calls and results all count as activity. */
  event(isResult: boolean, now: number = Date.now()): void {
    this.lastActivityAt = now;
    if (isResult) this.lastResultAt = now;
  }

  /** The open ones among `ids`, removed from the open set. */
  take(ids: string[]): string[] {
    const out = ids.filter((id) => this.pushedAt.has(id));
    for (const id of out) this.pushedAt.delete(id);
    return out;
  }

  /** Follow-ups a later result has answered, once the query has been quiet for the settle time. */
  settled(now: number = Date.now()): string[] {
    if (this.pushedAt.size === 0 || this.lastResultAt === 0) return [];
    if (now - this.lastActivityAt < this.settleMs) return [];
    return this.take([...this.pushedAt].filter(([, at]) => at < this.lastResultAt).map(([id]) => id));
  }

  takeAll(): string[] {
    return this.take([...this.pushedAt.keys()]);
  }
}
