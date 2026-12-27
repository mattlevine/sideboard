import { describe, expect, it } from 'vitest';
import { LeadNotes, UNCOVERED_AFTER_MS } from './lead-views.js';
import type { LeadRow } from './wire.js';

const claims = [{ id: 'w1', path: '/c/one', running: ['chat'] }];
const rows = (row: Partial<LeadRow>) => new Map([['w1', { id: 'w1', epoch: 1, leader: 'mac' as const, armable: false, ...row }]]);
const none = () => null;

describe('F11: why the cloud would not continue a checkout', () => {
  it('says so only once the reason has stayed, and drops it when it clears', () => {
    let now = 1000;
    const notes = new LeadNotes(() => now);
    notes.heard(claims, rows({ why: 'its chat has not reached your cloud yet' }), none);
    expect(notes.others(new Set())).toEqual([]);
    now += UNCOVERED_AFTER_MS;
    notes.heard(claims, rows({ why: 'its chat has not reached your cloud yet' }), none);
    expect(notes.others(new Set())).toEqual([{ path: '/c/one', state: 'uncovered', at: null, why: 'its chat has not reached your cloud yet' }]);
    notes.heard(claims, rows({ armable: true }), none);
    expect(notes.others(new Set())).toEqual([]);
    // With nothing running there is nothing to warn of.
    notes.heard([{ ...claims[0]!, running: [] }], rows({ why: 'it has no GitHub repository' }), none);
    now += UNCOVERED_AFTER_MS;
    expect(notes.others(new Set())).toEqual([]);
  });

  it('keeps a takeover that was given back until a new turn starts, and says it once', () => {
    const notes = new LeadNotes(() => 0);
    const failed = rows({ armable: true, epoch: 3, failed: { why: '2 cloud workspaces are already running', chats: ['chat'] } });
    notes.heard(claims, failed, none);
    expect(notes.others(new Set())).toMatchObject([{ why: '2 cloud workspaces are already running', failed: true }]);
    notes.started('/c/one');
    notes.heard(claims, failed, none);
    expect(notes.others(new Set())).toEqual([]);
  });
});
