import { describe, expect, it } from 'vitest';
import type { Attention } from './attention.js';
import { attentionNotes, ciAlertNotes } from './attention-notes.js';

const map = (entries: Array<[string, Attention]>) => new Map<string, Attention>(entries);

describe('attentionNotes', () => {
  it('notes a chat that newly needs input once', () => {
    const before = map([['a', 'working']]);
    const after = map([['a', 'needs_input']]);
    const first = attentionNotes({ event: null, before, after });
    expect(first.notes).toEqual([{ chatId: 'a', kind: 'needs_input' }]);
    expect(attentionNotes({ event: null, before: first.next, after }).notes).toEqual([]);
  });

  it('notes a chat that newly failed, a worker as much as an orchestrator', () => {
    const { notes } = attentionNotes({ event: null, before: map([['w', 'working']]), after: map([['w', 'failed']]) });
    expect(notes).toEqual([{ chatId: 'w', kind: 'failed' }]);
  });

  it('a new chat that appears already needing input is news', () => {
    expect(attentionNotes({ event: null, before: map([]), after: map([['n', 'needs_input']]) }).notes).toEqual([
      { chatId: 'n', kind: 'needs_input' },
    ]);
  });

  it('notes a clean finish', () => {
    const { notes } = attentionNotes({
      event: { type: 'turn_finished', threadId: 'a', exitCode: 0 },
      before: map([['a', 'working']]),
      after: map([['a', 'idle']]),
    });
    expect(notes).toEqual([{ chatId: 'a', kind: 'finished' }]);
  });

  it('skips the finish when the turn ended on a question (that note is the one that matters)', () => {
    const { notes } = attentionNotes({
      event: { type: 'turn_finished', threadId: 'a', exitCode: 0 },
      before: map([['a', 'working']]),
      after: map([['a', 'needs_input']]),
    });
    expect(notes).toEqual([{ chatId: 'a', kind: 'needs_input' }]);
  });

  it('is quiet when the person stopped the turn, including by sending the next message', () => {
    for (const exitCode of [0, 143]) {
      const { notes } = attentionNotes({
        event: { type: 'turn_finished', threadId: 'a', exitCode, routineStop: true },
        before: map([['a', 'working']]),
        after: map([['a', 'idle']]),
      });
      expect(notes).toEqual([]);
    }
  });

  it('an error event is a failure before the store catches up, and the later flip does not repeat it', () => {
    const first = attentionNotes({
      event: { type: 'error', threadId: 'a', message: 'boom' },
      before: map([['a', 'working']]),
      after: map([['a', 'working']]),
    });
    expect(first.notes).toEqual([{ chatId: 'a', kind: 'failed' }]);
    const later = attentionNotes({ event: null, before: first.next, after: map([['a', 'failed']]) });
    expect(later.notes).toEqual([]);
  });

  it('a non-zero exit is a failure; one already showing is not repeated', () => {
    const exit = { type: 'turn_finished' as const, threadId: 'a', exitCode: 1 };
    expect(attentionNotes({ event: exit, before: map([['a', 'working']]), after: map([['a', 'failed']]) }).notes).toEqual([
      { chatId: 'a', kind: 'failed' },
    ]);
    expect(attentionNotes({ event: exit, before: map([['a', 'failed']]), after: map([['a', 'failed']]) }).notes).toEqual([]);
  });

  it('ignores moves into the quiet states', () => {
    const { notes } = attentionNotes({
      event: null,
      before: map([['a', 'needs_input'], ['b', 'failed']]),
      after: map([['a', 'working'], ['b', 'idle'], ['c', 'ready_for_review'], ['d', 'done']]),
    });
    expect(notes).toEqual([]);
  });

  it('reports a burst as separate notes (the desktop batches them)', () => {
    const { notes } = attentionNotes({
      event: null,
      before: map([]),
      after: map([['a', 'needs_input'], ['b', 'needs_input'], ['c', 'failed']]),
    });
    expect(notes.map((n) => n.chatId)).toEqual(['a', 'b', 'c']);
  });
});

describe('ciAlertNotes', () => {
  const snap = (showing: Record<string, string>) => ({
    active: new Set(Object.values(showing)),
    showing: new Map(Object.entries(showing)),
  });

  it('a failure first read without its SHA does not alert again when the SHA arrives, but a later commit does', () => {
    let notified = new Set<string>();
    let out = ciAlertNotes({ notes: [], ci: snap({ w: 'acme/app#7@' }), notified });
    expect(out.notes).toEqual([{ chatId: 'w', kind: 'failed' }]);
    notified = out.notified;
    out = ciAlertNotes({ notes: [], ci: snap({ w: 'acme/app#7@aaa' }), notified });
    expect(out.notes).toEqual([]);
    notified = out.notified;
    out = ciAlertNotes({ notes: [], ci: snap({ w: 'acme/app#7@bbb' }), notified });
    expect(out.notes).toEqual([{ chatId: 'w', kind: 'failed' }]);
  });

  it('a SHA that arrives while the owner is working does not notify again when it goes idle', () => {
    let out = ciAlertNotes({ notes: [], ci: snap({ w: 'acme/app#7@' }), notified: new Set() });
    expect(out.notes).toHaveLength(1);
    // Working: nothing shows; the sync learns the SHA meanwhile.
    out = ciAlertNotes({ notes: [], ci: { active: new Set(['acme/app#7@aaa']), showing: new Map() }, notified: out.notified });
    expect(out.notes).toEqual([]);
    out = ciAlertNotes({ notes: [], ci: snap({ w: 'acme/app#7@aaa' }), notified: out.notified });
    expect(out.notes).toEqual([]);
  });

  it("replaces the chat-state note for a CI failure, and keeps other chats' notes", () => {
    const out = ciAlertNotes({
      notes: [{ chatId: 'w', kind: 'failed' }, { chatId: 'x', kind: 'failed' }],
      ci: snap({ w: 'acme/app#7@aaa' }),
      notified: new Set(['acme/app#7@aaa']),
    });
    expect(out.notes).toEqual([{ chatId: 'x', kind: 'failed' }]);
  });
});
