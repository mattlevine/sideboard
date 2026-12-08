import { describe, expect, it } from 'vitest';
import type { PeerNote } from '@sideboard-ai/core';
import { placePeerNotes } from './peer-note-lines';

const note = (id: string, ts: string): PeerNote => ({ id, fromId: 'x', fromTitle: 'X', text: id, ts });
const msg = (ts: string) => ({ ts });

describe('placePeerNotes', () => {
  it('puts each note above the first message at or after it, the rest at the end', () => {
    const messages = [msg('2026-12-04T10:00:00Z'), msg('2026-12-04T10:05:00Z'), msg('2026-12-04T10:10:00Z')];
    const placed = placePeerNotes(messages, [
      note('late', '2026-12-04T10:20:00Z'),
      note('first', '2026-12-04T09:00:00Z'),
      note('mid-a', '2026-12-04T10:06:00Z'),
      note('mid-b', '2026-12-04T10:07:00Z'),
    ]);
    expect([...placed.before].map(([i, ns]) => [i, ns.map((n) => n.id)])).toEqual([
      [0, ['first']],
      [2, ['mid-a', 'mid-b']],
    ]);
    expect(placed.trailing.map((n) => n.id)).toEqual(['late']);
  });

  it('handles no notes and no messages', () => {
    expect(placePeerNotes([msg('2026-12-04T10:00:00Z')], undefined).trailing).toEqual([]);
    expect(placePeerNotes([], [note('a', '2026-12-04T10:00:00Z')]).trailing.map((n) => n.id)).toEqual(['a']);
  });
});
