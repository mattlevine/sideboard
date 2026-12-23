import type { OrchestratorEvent } from '../types/thread.js';
import type { Attention } from './attention.js';

/** What changed that the person might be told about. */
export type AttentionNoteKind = 'needs_input' | 'failed' | 'finished';

export type AttentionNote = { chatId: string; kind: AttentionNoteKind };

export type AttentionSnapshot = ReadonlyMap<string, Attention>;

/**
 * Notes for one change: a chat that newly needs input, a chat that newly
 * failed (agent error or CI), and a turn that finished cleanly. Desktop
 * notifications and phone pushes both decide from this.
 *
 * - A state that was already showing is not repeated.
 * - A turn the person stopped (including by sending the next message) is
 *   not news (`routineStop`).
 * - A finish is skipped when the chat needs input or failed: that alert is
 *   the one that matters.
 * - An `error` event (or a non-zero exit) is a failure even when the store
 *   has not caught up yet; `next` records it so the later state flip does
 *   not alert twice.
 *
 * Callers keep `next` as the `before` of the following call.
 */
export function attentionNotes(input: {
  event: OrchestratorEvent | null;
  before: AttentionSnapshot;
  after: AttentionSnapshot;
}): { notes: AttentionNote[]; next: Map<string, Attention> } {
  const notes: AttentionNote[] = [];
  const noted = new Set<string>();
  const next = new Map(input.after);
  for (const [chatId, state] of input.after) {
    if (state !== 'needs_input' && state !== 'failed') continue;
    if (input.before.get(chatId) === state) continue;
    notes.push({ chatId, kind: state });
    noted.add(chatId);
  }
  const event = input.event;
  if (!event || (event.type !== 'turn_finished' && event.type !== 'error')) return { notes, next };
  if (event.type === 'turn_finished' && event.routineStop) return { notes, next };
  const chatId = event.threadId;
  if (noted.has(chatId)) return { notes, next };
  const failed = event.type === 'error' || (event.exitCode != null && event.exitCode !== 0);
  if (failed) {
    if (input.before.get(chatId) !== 'failed') notes.push({ chatId, kind: 'failed' });
    next.set(chatId, 'failed');
    return { notes, next };
  }
  const state = input.after.get(chatId);
  if (state === 'needs_input' || state === 'failed') return { notes, next };
  notes.push({ chatId, kind: 'finished' });
  return { notes, next };
}

/**
 * Failing CI right now, by alert key (`ciAlertKey`: PR + head SHA).
 * `active`: every failing (PR, SHA), whatever its chats are doing.
 * `showing`: owner chat → key, where that chat is failed because of CI.
 */
export type CiAlertSnapshot = {
  active: ReadonlySet<string>;
  showing: ReadonlyMap<string, string>;
};

/** `pr@sha` → `pr@`: a key recorded before the head commit was known. */
function unknownShaKey(key: string): string {
  return key.slice(0, key.lastIndexOf('@') + 1);
}

/**
 * CI failure notes keyed by (PR, head SHA), not by a chat's state flipping
 * (decided 2026-12-18, docs/system/attention.md):
 * - a `failed` note whose cause is CI is dropped, and the owner gets one note
 *   per new key it shows;
 * - a key stays notified while that commit's CI is still red, so the owner going
 *   working → idle, or another chat becoming owner, does not notify again;
 * - a new failing commit is a new key; green, then red again, is too.
 * Callers keep `notified` for the next call.
 */
export function ciAlertNotes(input: {
  notes: AttentionNote[];
  ci: CiAlertSnapshot;
  notified: ReadonlySet<string>;
}): { notes: AttentionNote[]; notified: Set<string> } {
  const notes = input.notes.filter((note) => !(note.kind === 'failed' && input.ci.showing.has(note.chatId)));
  const keep = new Set<string>();
  for (const [chatId, key] of input.ci.showing) {
    const loose = unknownShaKey(key);
    // The same failure read once without its SHA (or now without it) is not a new one.
    const known =
      input.notified.has(key) ||
      input.notified.has(loose) ||
      (key === loose && [...input.notified].some((k) => unknownShaKey(k) === loose));
    if (!known && !keep.has(key) && !notes.some((note) => note.chatId === chatId && note.kind === 'failed')) {
      notes.push({ chatId, kind: 'failed' });
    }
    keep.add(key);
  }
  // Keep a key while its commit is still red. A key recorded before its SHA was
  // known becomes the SHA that arrives (even while the owner is working and
  // nothing shows), so the owner going idle on that commit is not news.
  const notified = new Set<string>();
  for (const key of [...input.notified, ...keep]) {
    if (input.ci.active.has(key)) notified.add(key);
    else if (key === unknownShaKey(key)) {
      for (const live of input.ci.active) if (unknownShaKey(live) === key) notified.add(live);
    } else if (input.ci.active.has(unknownShaKey(key))) notified.add(key);
  }
  return { notes, notified };
}

/**
 * Unanswered `limit` completion verdicts (`unmetDoneWhen`) by key (PR + when the
 * verdict landed). `active`: every one, whatever its chat shows. `showing`:
 * worker chat → key, where that chat needs input because of it.
 */
export type DoneWhenSnapshot = CiAlertSnapshot;

/**
 * One `needs_input` note per verdict, however the chat's other states come and
 * go (a later question or failure is still its own change, because the watch
 * reads chat states without the verdict). The verdict replaces a finish in the
 * same batch and goes out beside a failing CI note. Callers keep `notified`
 * for the next call.
 */
export function doneWhenAlertNotes(input: {
  notes: AttentionNote[];
  doneWhen: DoneWhenSnapshot;
  notified: ReadonlySet<string>;
}): { notes: AttentionNote[]; notified: Set<string> } {
  let notes = input.notes;
  const notified = new Set([...input.notified].filter((key) => input.doneWhen.active.has(key)));
  for (const [chatId, key] of input.doneWhen.showing) {
    if (notified.has(key)) continue;
    notified.add(key);
    notes = notes.filter((note) => !(note.chatId === chatId && note.kind === 'finished'));
    if (!notes.some((note) => note.chatId === chatId && note.kind === 'needs_input')) notes = [...notes, { chatId, kind: 'needs_input' }];
  }
  return { notes, notified };
}
