import { describe, expect, it } from 'bun:test';

import { FollowUpAcks } from './followup-acks.js';

const SETTLE = 1000;

describe('FollowUpAcks', () => {
  it('keeps a pushed follow-up open while its turn runs (a stop now hands it back)', () => {
    const acks = new FollowUpAcks(SETTLE);
    acks.add(['m1'], 100);
    acks.event(false, 200);
    expect(acks.settled(5000)).toEqual([]);
    expect(acks.size).toBe(1);
  });

  it('completes a follow-up when the result of its own turn arrives', () => {
    const acks = new FollowUpAcks(SETTLE);
    acks.add(['m1', 'm2'], 100);
    expect(acks.take(['m1', 'x'])).toEqual(['m1']);
    expect(acks.size).toBe(1);
  });

  it('completes a follow-up folded into a running turn once a later result is followed by quiet', () => {
    const acks = new FollowUpAcks(SETTLE);
    acks.add(['m1'], 100);
    acks.event(true, 300); // the running turn ends; m1 was read inside it
    expect(acks.settled(300 + SETTLE - 1)).toEqual([]); // not quiet long enough yet
    expect(acks.settled(300 + SETTLE)).toEqual(['m1']);
    expect(acks.size).toBe(0);
  });

  it('does not complete while the agent is still active after the result', () => {
    const acks = new FollowUpAcks(SETTLE);
    acks.add(['m1'], 100);
    acks.event(true, 300);
    acks.event(false, 900); // a new turn (the dequeued follow-up) is thinking
    expect(acks.settled(300 + SETTLE)).toEqual([]);
    expect(acks.settled(900 + SETTLE)).toEqual(['m1']);
  });

  it('never completes a follow-up pushed after the last result, however quiet', () => {
    const acks = new FollowUpAcks(SETTLE);
    acks.event(true, 100);
    acks.add(['m1'], 200);
    expect(acks.settled(200 + 10 * SETTLE)).toEqual([]);
    expect(acks.takeAll()).toEqual(['m1']);
    expect(acks.size).toBe(0);
  });

  it('settles nothing before any result', () => {
    const acks = new FollowUpAcks(SETTLE);
    acks.add(['m1'], 100);
    expect(acks.settled(100 + 10 * SETTLE)).toEqual([]);
  });
});
