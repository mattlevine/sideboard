import { describe, expect, it } from 'vitest';
import { SlackHeldQueue, SLACK_HELD_MAX_PER_USER, type SlackHeldMessage } from './relay-held.js';

const held = (n: number, told: boolean): SlackHeldMessage => ({
  message: { teamId: 'T1', channelId: 'D1', ts: `${n}.0`, userId: 'U1', text: `m${n}`, kind: 'dm' },
  seq: n,
  receivedAt: Date.now(),
  told,
});

describe('SlackHeldQueue cap', () => {
  it('never keeps more than 20, told or not', () => {
    const queue = new SlackHeldQueue();
    for (let i = 1; i <= SLACK_HELD_MAX_PER_USER; i++) expect(queue.add('k', held(i, false))).toBe(true);
    expect(queue.add('k', held(21, true))).toBe(false);
    expect(queue.size('k')).toBe(20);
  });

  it('leaves room for messages that are out to a Mac', () => {
    const queue = new SlackHeldQueue();
    for (let i = 1; i <= 15; i++) queue.add('k', held(i, false));
    expect(queue.add('k', held(16, false), 5)).toBe(false);
    expect(queue.add('k', held(16, false), 4)).toBe(true);
  });
});
