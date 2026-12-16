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
