import type { PeerNote } from '@sideboard-ai/core';

export interface PeerNotePlacement {
  /** Message index → notes that arrived before that message (after the one above it). */
  before: Map<number, PeerNote[]>;
  /** Notes newer than every message. */
  trailing: PeerNote[];
}

const EMPTY: PeerNotePlacement = { before: new Map(), trailing: [] };

/**
 * Place peer notes (`note_orchestrator`) in the transcript by time: each note
 * sits just above the first message stamped at or after it. Notes are not
 * messages — they never started a turn — so they render as system lines.
 */
export function placePeerNotes(
  messages: ReadonlyArray<{ ts: string }>,
  notes: readonly PeerNote[] | undefined,
): PeerNotePlacement {
  if (!notes?.length) return EMPTY;
  const sorted = [...notes].sort((a, b) => a.ts.localeCompare(b.ts));
  const before = new Map<number, PeerNote[]>();
  const trailing: PeerNote[] = [];
  let i = 0;
  for (const note of sorted) {
    while (i < messages.length && (messages[i]!.ts ?? '') < note.ts) i += 1;
    if (i >= messages.length) trailing.push(note);
    else before.set(i, [...(before.get(i) ?? []), note]);
  }
  return { before, trailing };
}
