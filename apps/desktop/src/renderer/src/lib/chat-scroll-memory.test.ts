import { describe, expect, it } from 'vitest';
import {
  forgetChatScroll,
  recallChatScroll,
  rememberChatScroll,
  restoreScrollTarget,
} from './chat-scroll-memory';
import { recallOpenPhases, rememberOpenPhases, turnPhaseKey } from './turn-phase-memory';

describe('chat scroll memory', () => {
  it('remembers each chat separately for the session', () => {
    rememberChatScroll('a', { pinned: false, scrollTop: 420 });
    rememberChatScroll('b', { pinned: true, scrollTop: 9000 });
    expect(recallChatScroll('a')).toEqual({ pinned: false, scrollTop: 420 });
    expect(recallChatScroll('b')?.pinned).toBe(true);
    forgetChatScroll('a');
    expect(recallChatScroll('a')).toBeUndefined();
  });

  it('restores the exact scrollTop once the transcript is tall enough', () => {
    const snap = { pinned: false, scrollTop: 420 };
    expect(restoreScrollTarget(snap, { scrollHeight: 2000, clientHeight: 600 })).toBe(420);
  });

  it('waits while only the slim list row has rendered', () => {
    const snap = { pinned: false, scrollTop: 1800 };
    expect(restoreScrollTarget(snap, { scrollHeight: 900, clientHeight: 600 })).toBe('wait');
  });

  it('goes to the bottom for a chat that was following, or never seen', () => {
    expect(restoreScrollTarget({ pinned: true, scrollTop: 50 }, { scrollHeight: 2000, clientHeight: 600 })).toBe('bottom');
    expect(restoreScrollTarget(undefined, { scrollHeight: 2000, clientHeight: 600 })).toBe('bottom');
  });
});

describe('expanded tool groups memory', () => {
  it('keeps the open groups per message and drops empty sets', () => {
    const key = turnPhaseKey('chat-1', '2026-12-04T10:00:00.000Z');
    rememberOpenPhases(key, new Set([0, 2]));
    expect([...recallOpenPhases(key)]).toEqual([0, 2]);
    rememberOpenPhases(key, new Set());
    expect(recallOpenPhases(key).size).toBe(0);
    expect(turnPhaseKey(undefined, 'x')).toBeNull();
    expect(recallOpenPhases(null).size).toBe(0);
  });
});
