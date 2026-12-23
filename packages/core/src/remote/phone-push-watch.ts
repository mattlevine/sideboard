import { chatAttention, ciAlertKey, prIdentity, prNonOwnerIds, unmetDoneWhen, type Attention } from '../board/attention.js';
import {
  attentionNotes,
  ciAlertNotes,
  doneWhenAlertNotes,
  type AttentionNote,
  type CiAlertSnapshot,
  type DoneWhenSnapshot,
} from '../board/attention-notes.js';
import { isOpenPrState } from '../board/pr-state.js';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { listThreads } from '../store/thread-store.js';
import type { OrchestratorEvent } from '../types/thread.js';
import { isPhoneBoardEvent, subscribePhoneBoard } from './phone-board-sync.js';
import type { PushKind } from './push.js';

/**
 * Every live chat's attention state. Seen marks are left out: the watchers
 * act on needs input, failed, and finished, none of which depend on them.
 * Failing CI notifies once per workspace: only its PR owner turns failed.
 * The completion verdict is left out: `liveDoneWhenAlerts` notifies it.
 */
export function liveAttentionStates(): Map<string, Attention> {
  const out = new Map<string, Attention>();
  const threads = listThreads();
  const nonOwners = prNonOwnerIds(threads);
  for (const thread of threads) {
    out.set(thread.id, chatAttention(thread, { prOwner: !nonOwners.has(thread.id), doneWhen: false }).attention);
  }
  return out;
}

/** Failing CI by (PR, head SHA), and which owner chats show it (`ciAlertNotes`). */
export function liveCiAlerts(): CiAlertSnapshot {
  const threads = listThreads();
  const nonOwners = prNonOwnerIds(threads);
  const active = new Set<string>();
  const showing = new Map<string, string>();
  for (const thread of threads) {
    if (thread.prChecksFailed !== true || !isOpenPrState(thread.prUrl, thread.prState)) continue;
    const key = ciAlertKey(thread);
    active.add(key);
    if (nonOwners.has(thread.id)) continue;
    if (chatAttention(thread, { doneWhen: false }).cause === 'ci') showing.set(thread.id, key);
  }
  return { active, showing };
}

/** Unmet Done-when verdicts left to the person, and which worker chats show them (`doneWhenAlertNotes`). */
export function liveDoneWhenAlerts(): DoneWhenSnapshot {
  const active = new Set<string>();
  const showing = new Map<string, string>();
  for (const thread of listThreads()) {
    const check = unmetDoneWhen(thread);
    if (!check) continue;
    const key = `${prIdentity(check.prUrl)}@${check.at}`;
    active.add(key);
    if (chatAttention(thread).cause === 'done_when') showing.set(thread.id, key);
  }
  return { active, showing };
}

const NO_CI: CiAlertSnapshot = { active: new Set(), showing: new Map() };

/**
 * Attention changes since the last `flush`: chat states through
 * `attentionNotes`, CI failures through `ciAlertNotes` (one note per PR and
 * head commit), unmet Done-when verdicts through `doneWhenAlertNotes` (one per
 * verdict). What is already showing when it starts is not news.
 */
export function createAttentionTracker(opts: {
  states?: () => Map<string, Attention>;
  ciAlerts?: () => CiAlertSnapshot;
  doneWhen?: () => DoneWhenSnapshot;
} = {}): { flush: (event: OrchestratorEvent | null) => AttentionNote[] } {
  const read = opts.states ?? liveAttentionStates;
  // Injected chat states (tests) carry no CI keys unless they inject those too.
  const readCi = opts.ciAlerts ?? (opts.states ? () => NO_CI : liveCiAlerts);
  const readDoneWhen = opts.doneWhen ?? (opts.states ? () => NO_CI : liveDoneWhenAlerts);
  let before: Map<string, Attention> = read();
  let notified = new Set<string>(readCi().showing.values());
  let verdicts = new Set<string>(readDoneWhen().showing.values());
  return {
    flush(event) {
      const changed = attentionNotes({ event, before, after: read() });
      before = changed.next;
      const ci = ciAlertNotes({ notes: changed.notes, ci: readCi(), notified });
      notified = ci.notified;
      const unmet = doneWhenAlertNotes({ notes: ci.notes, doneWhen: readDoneWhen(), notified: verdicts });
      verdicts = unmet.notified;
      return unmet.notes;
    },
  };
}

/**
 * Call `onNotes` with each batch of attention changes (`attentionNotes`):
 * on a finished or failed turn right away, on other store changes after a
 * short debounce. Desktop notifications and phone pushes both run on this.
 */
export function startAttentionWatch(opts: {
  onNotes: (notes: AttentionNote[], event: OrchestratorEvent | null) => void;
  states?: () => Map<string, Attention>;
  ciAlerts?: () => CiAlertSnapshot;
  doneWhen?: () => DoneWhenSnapshot;
  events?: (listener: (event: OrchestratorEvent) => void) => () => void;
  subscribe?: (notify: () => void) => () => void;
  debounceMs?: number;
}): () => void {
  const tracker = createAttentionTracker({ states: opts.states, ciAlerts: opts.ciAlerts, doneWhen: opts.doneWhen });
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = (event: OrchestratorEvent | null) => {
    const notes = tracker.flush(event);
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
