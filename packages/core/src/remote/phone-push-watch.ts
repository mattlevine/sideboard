import { chatAttention, prNonOwnerIds, type Attention } from '../board/attention.js';
import { attentionNotes, type AttentionNote } from '../board/attention-notes.js';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { listThreads } from '../store/thread-store.js';
import type { OrchestratorEvent } from '../types/thread.js';
import { isPhoneBoardEvent, subscribePhoneBoard } from './phone-board-sync.js';
import type { PushKind } from './push.js';

/**
 * Every live chat's attention state. Seen marks are left out: the watchers
 * act on needs input, failed, and finished, none of which depend on them.
 * Failing CI notifies once per workspace: only its PR owner turns failed.
 */
export function liveAttentionStates(): Map<string, Attention> {
  const out = new Map<string, Attention>();
  const threads = listThreads();
  const nonOwners = prNonOwnerIds(threads);
  for (const thread of threads) {
    out.set(thread.id, chatAttention(thread, { prOwner: !nonOwners.has(thread.id) }).attention);
  }
  return out;
}

/**
 * Call `onNotes` with each batch of attention changes (`attentionNotes`):
 * on a finished or failed turn right away, on other store changes after a
 * short debounce. Desktop notifications and phone pushes both run on this.
 */
export function startAttentionWatch(opts: {
  onNotes: (notes: AttentionNote[], event: OrchestratorEvent | null) => void;
  states?: () => Map<string, Attention>;
  events?: (listener: (event: OrchestratorEvent) => void) => () => void;
  subscribe?: (notify: () => void) => () => void;
  debounceMs?: number;
}): () => void {
  const read = opts.states ?? liveAttentionStates;
  let before: Map<string, Attention> = read();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (event: OrchestratorEvent | null) => {
    const { notes, next } = attentionNotes({ event, before, after: read() });
    before = next;
    if (notes.length) opts.onNotes(notes, event);
  };

  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush(null);
    }, opts.debounceMs ?? 300);
  };

  const onEvent = (event: OrchestratorEvent) => {
    if (event.type === 'turn_finished' || event.type === 'error') {
      if (timer) clearTimeout(timer);
      timer = null;
      flush(event);
      return;
    }
    if (isPhoneBoardEvent(event)) schedule();
  };

  const offEvents = (opts.events ?? ((listener) => getOrchestrator().on(listener)))(onEvent);
  const offFiles = (opts.subscribe ?? subscribePhoneBoard)(() => schedule());
  return () => {
    if (timer) clearTimeout(timer);
    offEvents();
    offFiles();
  };
}

/** Phone push kind for an attention note. */
export function pushKindFor(kind: AttentionNote['kind']): PushKind {
  return kind === 'needs_input' ? 'needs_you' : kind;
}

/**
 * While this Mac is connected to Sideboard's relay, tell it when a chat
 * starts needing someone, fails, or finishes a turn. The relay drops a phone
 * that is already connected.
 */
export function startPhonePushWatch(opts: {
  enabled: () => boolean;
  send: (note: { chatId: string; kind: PushKind }) => void;
  states?: () => Map<string, Attention>;
  events?: (listener: (event: OrchestratorEvent) => void) => () => void;
  subscribe?: (notify: () => void) => () => void;
  debounceMs?: number;
}): () => void {
  return startAttentionWatch({
    states: opts.states,
    events: opts.events,
    subscribe: opts.subscribe,
    debounceMs: opts.debounceMs,
    onNotes: (notes) => {
      if (!opts.enabled()) return;
      for (const note of notes) opts.send({ chatId: note.chatId, kind: pushKindFor(note.kind) });
    },
  });
}
