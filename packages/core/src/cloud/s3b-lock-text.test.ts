import { describe, expect, it } from 'vitest';
import { lockResultText, type LockResult } from './client/client-state.js';

/** S3b (§17.5; security review, finding 12): Lock's assistant address is its own, third result. */

const base: LockResult = { relayDisconnect: true, hostConfirmed: true, elapsedMs: 10 };

describe('Lock: three separate results', () => {
  it('(s3b check 3, partial: the text; the relay’s value and the signed statement run in the edge e2e) the host-signed closure is the only thing that says closed', () => {
    const text = lockResultText({ ...base, connector: { grantsRevoked: 2, tunnelClosed: true }, edgeReachableUntil: Date.now() + 5 * 60_000 });
    expect(text).toHaveLength(3);
    expect(text[2]).toBe('Assistant address closed, confirmed by your cloud host; 2 assistant grants revoked.');
  });

  it('without the host’s word, it says until when the address can stay reachable (the edge credential’s expiry), or up to 10 minutes when unknown', () => {
    const until = new Date(2026, 11, 16, 14, 5).getTime();
    const frozen = lockResultText({ ...base, hostConfirmed: false, connector: null, edgeReachableUntil: until });
    expect(frozen[frozen.length - 1]).toMatch(/can stay reachable until \D*(14|0?2).05/);
    expect(frozen.join(' ')).not.toMatch(/\blocked\b/i);
    const notClosed = lockResultText({ ...base, connector: { grantsRevoked: 1, tunnelClosed: false } });
    expect(notClosed[notClosed.length - 1]).toMatch(/up to 10 minutes/);
  });

  it('says nothing about an assistant address when none was in use', () => {
    expect(lockResultText({ ...base, connector: { grantsRevoked: 0, tunnelClosed: true }, edgeReachableUntil: null })).toHaveLength(2);
    expect(lockResultText(base)).toHaveLength(2);
  });
});
