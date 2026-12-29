import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fenceKey, updateFence } from './fence-file.js';
import { LeadNotes, leadViews, UNCOVERED_AFTER_MS } from './lead-views.js';
import type { MacHandback } from './mac-handback.js';
import type { LeadRow } from './wire.js';

const claims = [{ id: 'w1', path: '/c/one', running: ['chat'] }];
const rows = (row: Partial<LeadRow>) => new Map([['w1', { id: 'w1', epoch: 1, leader: 'mac' as const, armable: false, ...row }]]);
const none = () => null;
const armed = () => true;
const FULL = '3 cloud workspaces are already running';

describe('F11: why the cloud would not continue a checkout', () => {
  it('says so only once the reason has stayed, and drops it when it clears', () => {
    let now = 1000;
    const notes = new LeadNotes(() => now);
    notes.heard(claims, rows({ why: 'its chat has not reached your cloud yet' }), none, armed);
    expect(notes.others(new Set())).toEqual([]);
    now += UNCOVERED_AFTER_MS;
    notes.heard(claims, rows({ why: 'its chat has not reached your cloud yet' }), none, armed);
    expect(notes.others(new Set())).toEqual([{ path: '/c/one', state: 'uncovered', at: null, why: 'its chat has not reached your cloud yet' }]);
    notes.heard(claims, rows({ armable: true }), none, armed);
    expect(notes.others(new Set())).toEqual([]);
    // With nothing running there is nothing to warn of.
    notes.heard([{ ...claims[0]!, running: [] }], rows({ why: 'it has no GitHub repository' }), none, armed);
    now += UNCOVERED_AFTER_MS;
    expect(notes.others(new Set())).toEqual([]);
  });

  it('drops what it said of a workspace that left the mirror list', () => {
    let now = 1000;
    const notes = new LeadNotes(() => now);
    const beat = () => notes.heard(claims, rows({ why: FULL, queued: true }), none, armed);
    beat();
    now += UNCOVERED_AFTER_MS;
    beat();
    expect(notes.others(new Set())).toMatchObject([{ path: '/c/one', queued: true }]);
    // Its project is kept on this Mac now: the next beats name only the others, and the reason for that is the mirror's to give.
    notes.heard([{ id: 'w2', path: '/c/two', running: [] }], new Map(), none, armed);
    expect(notes.others(new Set())).toEqual([]);
    expect(notes.word(fenceKey('/c/one'))).toBeUndefined();
  });

  it('says queued only once the host was told this Mac fences it, without waiting a minute again', () => {
    let now = 1000;
    let fenced = false;
    const notes = new LeadNotes(() => now);
    const beat = (row: Partial<LeadRow>, missing: string | null = null) => notes.heard(claims, rows(row), () => missing, () => fenced);
    const full = { why: FULL, queued: true as const };
    beat(full);
    now += UNCOVERED_AFTER_MS;
    beat(full);
    expect(notes.others(new Set())).toEqual([{ path: '/c/one', state: 'uncovered', at: null, why: FULL }]);
    fenced = true;
    beat(full);
    expect(notes.others(new Set())).toEqual([{ path: '/c/one', state: 'uncovered', at: null, why: FULL, queued: true }]);
    expect(notes.word(fenceKey('/c/one'))).toEqual({ why: FULL, queued: true });
    // Its turn's files are not there yet: that is what is in the way, and it is not in line.
    beat(full, 'this turn’s files have not reached your cloud yet');
    expect(notes.others(new Set())).toEqual([]);
  });

  it('keeps a takeover that was given back until a new turn starts, and says it once', () => {
    const notes = new LeadNotes(() => 0);
    const failed = rows({ armable: true, epoch: 3, failed: { why: '2 cloud workspaces are already running', chats: ['chat'] } });
    notes.heard(claims, failed, none, armed);
    expect(notes.others(new Set())).toMatchObject([{ why: '2 cloud workspaces are already running', failed: true }]);
    notes.started('/c/one');
    notes.heard(claims, failed, none, armed);
    expect(notes.others(new Set())).toEqual([]);
  });
});

describe('F11: that the cloud is still working', () => {
  it('goes unsaid while the cloud leads, and is said once the person goes on without it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lead-views-'));
    const busy = { cards: () => ({}), unfinished: () => [], why: () => 'agents are still working there', working: () => true, stuck: () => false } as unknown as MacHandback;
    const view = (state: 'cloud' | 'kept') => {
      updateFence((file) => void (file.workspaces[fenceKey('/c/one')] = { id: 'w1', state, epoch: 2, path: '/c/one', roots: [] }), dir);
      return leadViews(dir, 1000, new LeadNotes(() => 0), busy)[0];
    };
    expect(view('cloud')).not.toHaveProperty('note');
    expect(view('kept')).toMatchObject({ note: 'agents are still working there' });
    rmSync(dir, { recursive: true, force: true });
  });
});
